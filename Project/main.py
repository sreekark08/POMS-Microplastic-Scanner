import os, time, threading, collections, shutil
from typing import Optional, Tuple
import cv2
import numpy as np
from fastapi import FastAPI, UploadFile, File, HTTPException
from fastapi.responses import StreamingResponse, FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

BASE = os.path.dirname(os.path.abspath(__file__))
UPLOAD_DIR = os.path.join(BASE, "uploads")
STATIC_DIR = os.path.join(BASE, "static")
os.makedirs(UPLOAD_DIR, exist_ok=True)
os.makedirs(STATIC_DIR, exist_ok=True)

IS_CLOUD = bool(os.getenv("RENDER") or os.getenv("HEADLESS"))

app = FastAPI()
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

state = {
    "blur": 3,
    "threshold": 25,      # min contrast above local background (0 = auto)
    "min_area": 50,
    "max_area": 5000,     # rejects big glowing smears / rainbow patches
    "bg_size": 51,        # must be bigger than the widest particle
    "edge_min": 20,       # min edge sharpness; rainbow gradients are soft
    "mode": "crossed",    # "crossed" | "plain" | "dual"
    "live": 0, "hist": collections.deque(maxlen=30),
    "video": False, "image": None,
    "ref": None,          # blank crossed frame, single channel (stray light + stress rainbow)
    "plain": None,        # same field with analyzer removed, BGR (for opaque particles)
    "fibers": 0, "fragments": 0,
    "cam_index": None,
    "cam_fourcc": None,
}
latest = {"normal": None, "mask": None, "raw": None}
lock = threading.Lock()
cap: Optional[cv2.VideoCapture] = None


def lock_camera(c):
    """Fixed exposure/WB so frames are comparable (support depends on camera/OS)."""
    if c is None:
        return
    try:
        c.set(cv2.CAP_PROP_AUTO_EXPOSURE, 0.25)   # manual mode on V4L2/DSHOW where supported
        c.set(cv2.CAP_PROP_AUTO_WB, 0)
    except Exception:
        pass


def _try_open_dshow(
    index: int,
    fourcc_str: str,
    width: int = 640,
    height: int = 480,
    warmup_frames: int = 6,
) -> Optional[cv2.VideoCapture]:
    """Open camera index with CAP_DSHOW, configure FOURCC & warm-up frames."""
    c = cv2.VideoCapture(index, cv2.CAP_DSHOW)
    if not c.isOpened():
        c.release()
        return None

    c.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*fourcc_str))
    c.set(cv2.CAP_PROP_FRAME_WIDTH, width)
    c.set(cv2.CAP_PROP_FRAME_HEIGHT, height)
    c.set(cv2.CAP_PROP_BUFFERSIZE, 1)
    lock_camera(c)

    time.sleep(0.35)
    for _ in range(warmup_frames):
        c.read()

    for _ in range(4):
        ret, frame = c.read()
        if ret and frame is not None and frame.size > 0:
            return c

    c.release()
    return None


def open_microscope_capture(
    preferred_index: Optional[int] = None,
    candidate_indices: Tuple[int, ...] = (1, 2, 3, 4),
    formats: Tuple[str, ...] = ("MJPG", "YUY2"),
) -> Tuple[Optional[cv2.VideoCapture], Optional[int], Optional[str]]:
    """Auto-detect USB microscope index (skipping 0 unless explicitly requested)
    with CAP_DSHOW, MJPG/YUY2 fallback, and warm-up frame flushing."""
    if IS_CLOUD:
        return None, None, None

    indices = (preferred_index,) if preferred_index is not None else candidate_indices
    for idx in indices:
        if idx is None or idx < 0:
            continue
        for fmt in formats:
            c = _try_open_dshow(idx, fmt)
            if c is not None:
                return c, idx, fmt
    return None, None, None


if not IS_CLOUD:
    cap, active_idx, active_fmt = open_microscope_capture()
    state["cam_index"] = active_idx
    state["cam_fourcc"] = active_fmt


class Params(BaseModel):
    blur: int
    threshold: int
    min_area: int
    max_area: int = 5000
    bg_size: int = 51
    edge_min: float = 20
    mode: str = "crossed"


class Source(BaseModel):
    source: int = 0


# ---------------- helpers ----------------
def odd(n):
    n = max(1, int(n))
    return n + (n % 2 == 0)


def v_channel(img):
    # max(B,G,R) keeps dim blue/purple interference colours that plain gray loses
    return img.max(axis=2)


def downscale(img, limit=1280):
    h, w = img.shape[:2]
    if max(h, w) > limit:
        s = limit / max(h, w)
        img = cv2.resize(img, (int(w * s), int(h * s)))
    return img


async def read_image(file: UploadFile):
    data = np.frombuffer(await file.read(), np.uint8)
    img = cv2.imdecode(data, cv2.IMREAD_COLOR)
    if img is None:
        raise HTTPException(status_code=400, detail="Could not read this image")
    return downscale(img)


def fit_to(arr, shape):
    """Resize a reference to the live frame size if they differ (cheap no-op when equal)."""
    if arr is None or arr.shape[:2] == shape[:2]:
        return arr
    return cv2.resize(arr, (shape[1], shape[0]))


def aspect_warning(ref_shape):
    """Warn if the reference has a different aspect ratio than the current sample."""
    cur = state["image"] if state["image"] is not None else latest["raw"]
    if cur is None:
        return None
    a = ref_shape[1] / ref_shape[0]
    b = cur.shape[1] / cur.shape[0]
    if abs(a - b) / b > 0.02:
        return (
            "Reference image has a different shape than the sample, so it will be stretched "
            "to fit. Use the same camera, framing and resolution for best results."
        )
    return None


# ---------------- detection ----------------
def analyze(sig, p, kind):
    """sig: uint8 image where particles are BRIGHT. Returns kept contours + labels."""
    k = odd(p["blur"])
    s = cv2.GaussianBlur(sig, (k, k), 0)

    # White top-hat: removes anything wider than bg_size (rainbow, glare, gradients)
    ks = odd(p["bg_size"])
    se = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (ks, ks))
    th = cv2.morphologyEx(s, cv2.MORPH_TOPHAT, se)

    t = p["threshold"]
    if t <= 0:  # robust auto threshold from noise level
        med = np.median(th)
        mad = np.median(np.abs(th.astype(np.int16) - med))
        t = max(8, med + 6 * 1.4826 * mad)

    mask = (th >= t).astype(np.uint8) * 255
    k3 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, k3)    # kills thin colour fringes/noise
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, k3)

    gx = cv2.Sobel(s, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(s, cv2.CV_32F, 0, 1, ksize=3)
    grad = cv2.magnitude(gx, gy)

    cnts, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    kept = []
    for c in cnts:
        area = cv2.contourArea(c)
        if area < p["min_area"] or area > p["max_area"]:
            continue
        x, y, w, h = cv2.boundingRect(c)
        c0 = c - [x, y]

        # hysteresis: blob must contain a clearly strong pixel, not just a faint smear
        blob = np.zeros((h, w), np.uint8)
        cv2.drawContours(blob, [c0], -1, 255, -1)
        if th[y:y+h, x:x+w][blob > 0].max() < 1.5 * t:
            continue

        # edge sharpness: real particles have crisp borders, rainbow glare is soft
        ring = np.zeros((h, w), np.uint8)
        cv2.drawContours(ring, [c0], -1, 255, 1)
        if grad[y:y+h, x:x+w][ring > 0].mean() < p["edge_min"]:
            continue

        (_, _), (rw, rh), _ = cv2.minAreaRect(c)
        aspect = max(rw, rh) / max(1.0, min(rw, rh))
        label = "fiber" if aspect >= 3 else "fragment"
        kept.append((c, label, kind))
    return kept


def detect(frame, p):
    mode = p["mode"]
    results = []

    if mode in ("crossed", "dual"):
        v = v_channel(frame).astype(np.int16)
        ref = fit_to(state["ref"], v.shape)
        if ref is not None:
            v = v - ref.astype(np.int16)                  # subtract blank frame
        sig = np.clip(v, 0, 255).astype(np.uint8)
        results += analyze(sig, p, "birefringent")

    if mode == "plain":
        sig = 255 - v_channel(frame)                       # dark particles -> bright
        results += analyze(sig, p, "opaque")

    if mode == "dual" and state["plain"] is not None:
        pl = fit_to(state["plain"], frame.shape)
        dark = analyze(255 - v_channel(pl), p, "opaque")
        # drop dark blobs that are already explained by a glowing particle
        bright_mask = np.zeros(frame.shape[:2], np.uint8)
        for c, _, _ in results:
            cv2.drawContours(bright_mask, [c], -1, 255, -1)
        bright_mask = cv2.dilate(bright_mask, None, iterations=3)
        for c, lab, kd in dark:
            m = cv2.moments(c)
            if m["m00"] == 0:
                continue
            cx, cy = int(m["m10"] / m["m00"]), int(m["m01"] / m["m00"])
            if bright_mask[cy, cx] == 0:
                results.append((c, lab, kd))
    return results


COLORS = {"birefringent": (0, 255, 0), "opaque": (0, 165, 255)}


def worker():
    global cap
    consecutive_misses = 0
    while True:
        try:
            frame = None
            if state["image"] is not None:
                frame = state["image"].copy()
            else:
                with lock:
                    if cap is not None and cap.isOpened():
                        ok, grabbed = cap.read()
                        if ok and grabbed is not None and grabbed.size > 0:
                            frame = grabbed
                            consecutive_misses = 0
                        elif state["video"]:
                            cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                            ok2, grabbed2 = cap.read()
                            if ok2 and grabbed2 is not None and grabbed2.size > 0:
                                frame = grabbed2
                                consecutive_misses = 0
                        else:
                            consecutive_misses += 1
                            if not IS_CLOUD and consecutive_misses >= 12:
                                cap.release()
                                cap, idx, fmt = open_microscope_capture(preferred_index=state["cam_index"])
                                if cap is None:
                                    cap, idx, fmt = open_microscope_capture()
                                state["cam_index"], state["cam_fourcc"] = idx, fmt
                                consecutive_misses = 0
            if frame is None:
                time.sleep(0.1)
                continue

            latest["raw"] = frame.copy()
            p = dict(state)
            found = detect(frame, p)

            mask_view = np.zeros(frame.shape[:2], np.uint8)
            fibers = 0
            for c, label, kind in found:
                cv2.drawContours(mask_view, [c], -1, 255, -1)
                x, y, w, h = cv2.boundingRect(c)
                cv2.rectangle(frame, (x, y), (x + w, y + h), COLORS[kind], 2)
                fibers += label == "fiber"

            n = len(found)
            state["live"] = n
            state["fibers"], state["fragments"] = fibers, n - fibers
            state["hist"].append(n)
            avg = sum(state["hist"]) / len(state["hist"])
            cv2.putText(
                frame, f"Live: {n}  Avg30: {avg:.1f}  [{p['mode']}]",
                (10, 25), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 255, 0), 2
            )
            latest["normal"] = cv2.imencode(".jpg", frame)[1].tobytes()
            latest["mask"] = cv2.imencode(".jpg", mask_view)[1].tobytes()
        except Exception as e:           # never let the worker thread die
            print("worker error:", e)
            time.sleep(0.2)
        time.sleep(0.03)


threading.Thread(target=worker, daemon=True).start()


def mjpeg(key):
    while True:
        if latest[key]:
            yield b"--frame\r\nContent-Type: image/jpeg\r\n\r\n" + latest[key] + b"\r\n"
        time.sleep(0.03)


# ---------------- routes ----------------
@app.get("/")
def home():
    return FileResponse(os.path.join(BASE, "index.html"))


@app.post("/update_params")
def update_params(p: Params):
    if p.mode not in ("crossed", "plain", "dual"):
        raise HTTPException(400, "mode must be crossed, plain or dual")
    state.update(
        blur=odd(p.blur), threshold=p.threshold, min_area=p.min_area,
        max_area=p.max_area, bg_size=odd(p.bg_size),
        edge_min=p.edge_min, mode=p.mode
    )
    return {"ok": True}


@app.post("/capture_background")
def capture_background():
    """Empty slide/container, analyzer CROSSED. Removes stray light + stress rainbow."""
    if latest["raw"] is None:
        raise HTTPException(400, "no frame yet")
    state["ref"] = v_channel(latest["raw"]).copy()
    return {"ok": True}


@app.post("/capture_plain")
def capture_plain():
    """Same sample, same position, analyzer REMOVED. Used for opaque plastics."""
    if latest["raw"] is None:
        raise HTTPException(400, "no frame yet")
    state["plain"] = latest["raw"].copy()
    return {"ok": True}


@app.post("/upload_background")
async def upload_background(file: UploadFile = File(...)):
    img = await read_image(file)
    state["ref"] = v_channel(img).copy()
    return {"ok": True, "size": [img.shape[1], img.shape[0]], "warning": aspect_warning(img.shape)}


@app.post("/upload_plain")
async def upload_plain(file: UploadFile = File(...)):
    img = await read_image(file)
    state["plain"] = img.copy()
    return {"ok": True, "size": [img.shape[1], img.shape[0]], "warning": aspect_warning(img.shape)}


@app.post("/clear_background")
def clear_background():
    state["ref"] = None
    return {"ok": True}


@app.post("/clear_plain")
def clear_plain():
    state["plain"] = None
    return {"ok": True}


@app.post("/clear_references")
def clear_references():
    state["ref"] = None
    state["plain"] = None
    return {"ok": True}


@app.post("/set_source")
def set_source(s: Source):
    global cap
    if IS_CLOUD:
        raise HTTPException(400, "Live USB camera is unavailable on cloud server; upload a video or image.")
    state["image"] = None
    with lock:
        if cap is not None:
            cap.release()
        new_cap, idx, fmt = open_microscope_capture(preferred_index=s.source)
        cap = new_cap
        state["cam_index"] = idx
        state["cam_fourcc"] = fmt
        state["video"] = False
        if cap is None:
            raise HTTPException(400, f"Could not open camera index {s.source}")
    return {"ok": True, "source": idx, "fourcc": fmt}


@app.post("/upload_video")
async def upload_video(file: UploadFile = File(...)):
    global cap
    state["image"] = None
    name = os.path.basename(file.filename or "sample.mp4").replace(" ", "_")
    path = os.path.join(UPLOAD_DIR, name)
    with open(path, "wb") as f:
        shutil.copyfileobj(file.file, f)
    with lock:
        if cap is not None:
            cap.release()
        cap = cv2.VideoCapture(path)
        if not cap.isOpened():
            cap = None
            raise HTTPException(400, detail="OpenCV could not open this video")
        state["video"] = True
        state["cam_index"] = None
        state["cam_fourcc"] = None
    return {"ok": True, "file": name}


@app.post("/upload_image")
async def upload_image(file: UploadFile = File(...)):
    state["image"] = await read_image(file)
    return {"ok": True}


@app.get("/stats")
def stats():
    avg = sum(state["hist"]) / len(state["hist"]) if state["hist"] else 0
    level = "SAFE" if avg < 10 else "MODERATE" if avg <= 35 else "CRITICAL"
    return {
        "live_count": state["live"],
        "avg_count": round(avg, 1),
        "danger_level": level,
        "fibers": state["fibers"],
        "fragments": state["fragments"],
        "has_bg": state["ref"] is not None,
        "has_plain": state["plain"] is not None,
        "is_cloud": IS_CLOUD,
        "cam_index": state["cam_index"],
    }


@app.get("/video_feed")
def video_feed():
    return StreamingResponse(mjpeg("normal"), media_type="multipart/x-mixed-replace; boundary=frame")


@app.get("/processed_feed")
def processed_feed():
    return StreamingResponse(mjpeg("mask"), media_type="multipart/x-mixed-replace; boundary=frame")