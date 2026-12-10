/* =====================================================================
 * POMS · Team Ecosphere — frontend for the FastAPI + OpenCV backend
 *
 *   POST /update_params   { blur, threshold, min_area, max_area, bg_size, edge_min, mode }
 *   POST /capture_background | /capture_plain | /upload_background | /upload_plain | /clear_references
 *   POST /set_source      { source: 0 }            (webcam)
 *   POST /upload_video    multipart/form-data, field "file"
 *   GET  /stats           -> { live_count, avg_count, danger_level, fibers, fragments }
 *   GET  /video_feed      MJPEG  -> <img id="normal-feed">
 *   GET  /processed_feed  MJPEG  -> <img id="processed-feed">
 *
 * The page is served by FastAPI itself, so API_BASE_URL stays "" (same origin).
 * ===================================================================== */
const API_BASE_URL = "";
const $ = id => document.getElementById(id);
const rnd = (a, b) => a + Math.random() * (b - a);

const DEFAULTS = { blur: 3, thr: 25, area: 50, maxarea: 5000, bg: 51, edge: 20, mode: "crossed" };
const MODE_HINT = {
  crossed: "Crossed: finds translucent, birefringent plastics (green boxes).",
  plain: "Plain: analyzer removed. Finds dark or opaque particles (orange boxes).",
  dual: "Dual: crossed live view plus the captured plain frame. Opaque candidates are orange."
};
const STREAMS = { "normal-feed": "/video_feed", "processed-feed": "/processed_feed" };
const REC = {
  safe: { t: "Maintain current water source. No additional aggressive filtration required.", c: "var(--green)", cls: "safe", lbl: "SAFE", ic: "✔" },
  mod:  { t: "Install a 1-micron mechanical sediment filter and utilize activated carbon block filters.", c: "var(--amber)", cls: "mod", lbl: "MODERATE HAZARD", ic: "⚠" },
  crit: { t: "IMMEDIATE ACTION: Do not consume. Implement a Reverse Osmosis (RO) membrane system and sub-micron (0.1 µm) glass fiber filtration.", c: "var(--red)", cls: "crit", lbl: "CRITICAL HAZARD", ic: "☣" }
};
const S = { running: true, source: "camera", fileName: "", live: 0, avg: 0, level: "safe", online: false, fibers: 0, fragments: 0, bg: false, plain: false };

/* ---------- Helpers ---------- */
// Accepts "SAFE", "Moderate Hazard", "CRITICAL HAZARD", etc.; falls back to the average.
function normLevel(d, avg) {
  const s = String(d || "").toLowerCase();
  if (s.includes("crit")) return "crit";
  if (s.includes("mod")) return "mod";
  if (s.includes("safe")) return "safe";
  return avg < 10 ? "safe" : avg <= 35 ? "mod" : "crit";
}
// Exact FastAPI keys. Blur and background size are always forced to odd kernel sizes.
const odd = n => (n % 2 === 0 ? n + 1 : n);
const getMode = () => document.querySelector("input[name=mode]:checked").value;
function params() {
  return {
    blur: odd(+$("blur").value), threshold: +$("thr").value, min_area: +$("area").value,
    max_area: +$("maxarea").value, bg_size: odd(+$("bg").value), edge_min: +$("edge").value, mode: getMode()
  };
}
async function post(path, body, isForm) {
  post.status = 0;
  try {
    const r = await fetch(API_BASE_URL + path, {
      method: "POST",
      headers: isForm || body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body)
    });
    post.status = r.status;
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r;
  } catch (e) { console.warn("POMS backend:", path, e.message); }
}
function setViewMsg() {   // overlay text on the video boxes when there is no stream
  const msg = !S.running ? "PAUSED · PRESS START SCANNER" : !S.online ? "WAITING FOR BACKEND…" : "";
  document.querySelectorAll(".view").forEach(v => msg ? v.setAttribute("data-msg", msg) : v.removeAttribute("data-msg"));
}
function setConn(on) {
  S.online = on;
  $("conn-dot").classList.toggle("off", !on);
  $("conn-txt").textContent = on ? "Backend connected" : "Backend offline";
  $("lbl1").textContent = $("lbl2").textContent = !S.running ? "PAUSED" : on ? "LIVE STREAM" : "OFFLINE";
  setViewMsg();
}

/* ---------- MJPEG streams (browser pulls them straight from FastAPI) ---------- */
function startStream(id) { $(id).src = API_BASE_URL + STREAMS[id] + "?t=" + Date.now(); }
function startStreams() { Object.keys(STREAMS).forEach(startStream); }
function stopStreams() { Object.keys(STREAMS).forEach(id => $(id).removeAttribute("src")); }
// If a stream drops (server restart, camera reconnect) retry every 3 s while running.
Object.keys(STREAMS).forEach(id => {
  $(id).onerror = () => { setConn(false); setTimeout(() => { if (S.running) startStream(id); }, 3000); };
});

/* ---------- Sliders -> POST /update_params ---------- */
function syncLabels() { $("v-blur").textContent = $("blur").value; $("v-thr").textContent = +$("thr").value === 0 ? "AUTO" : $("thr").value; $("v-area").textContent = $("area").value; $("v-maxarea").textContent = $("maxarea").value; $("v-bg").textContent = $("bg").value; $("v-edge").textContent = $("edge").value; $("mode-hint").textContent = MODE_HINT[getMode()]; $("v-vol").textContent = (+$("vol").value).toFixed(1); renderReport(); }
let sendTimer;
function sendParams() { clearTimeout(sendTimer); sendTimer = setTimeout(() => post("/update_params", params()), 60); }
["blur", "thr", "area", "maxarea", "bg", "edge"].forEach(id => $(id).addEventListener("input", () => {
  if ((id === "blur" || id === "bg") && $(id).value % 2 === 0) $(id).value = +$(id).value + 1;
  syncLabels(); sendParams();
}));
document.querySelectorAll("input[name=mode]").forEach(r => r.onchange = () => {
  syncLabels(); sendParams();
  if (getMode() === "dual" && !S.plain) refMsg("Dual mode needs a plain frame. Capture one first.", "err");
});

/* ---------- Reference frames: capture from the current frame, or upload a pre-taken image ---------- */
function refMsg(t, cls) { const e = $("refmsg"); e.textContent = t; e.className = "mono " + (cls || ""); }
function refStatus() {
  refMsg("Background: " + (S.bg ? "set" : "none") + " · Plain frame: " + (S.plain ? "set" : "none"), S.bg || S.plain ? "ok" : "");
}
function refFail(what) {
  refMsg(post.status === 404
    ? "Backend is outdated (404). Replace main.py with the new version and restart the server."
    : post.status === 400
      ? what + " failed. Start the camera, video or image first, or check the file."
      : what + " failed. Is the backend running?", "err");
}
async function refAction(path, what, flag, value) {
  const r = await post(path);
  if (r) { S[flag] = value; refStatus(); } else refFail(what);
  renderReport();
}
$("cap-bg").onclick = () => refAction("/capture_background", "Background capture", "bg", true);
$("cap-plain").onclick = () => refAction("/capture_plain", "Plain frame capture", "plain", true);
$("clr-bg").onclick = async () => {
  const r = await post("/clear_references");
  if (r) { S.bg = S.plain = false; refStatus(); } else refFail("Clear");
  renderReport();
};
async function uploadRef(path, file, flag) {
  if (!file) return;
  if (!/\.(jpe?g|png)$/i.test(file.name)) { refMsg("Unsupported type. Use .jpg, .jpeg or .png.", "err"); return; }
  if (file.size > 15 * 1024 * 1024) { refMsg("Image too large (max 15 MB).", "err"); return; }
  refMsg("Uploading " + file.name + "…");
  const fd = new FormData(); fd.append("file", file);
  const r = await post(path, fd, true);
  if (!r) { refFail("Upload"); return; }
  const d = await r.json().catch(() => ({}));
  S[flag] = true; refStatus();
  if (d.warning) refMsg(d.warning, "err");
  renderReport();
}
$("up-bg").onclick = () => $("bg-file").click();
$("up-plain").onclick = () => $("plain-file").click();
$("bg-file").onchange = e => { uploadRef("/upload_background", e.target.files[0], "bg"); e.target.value = ""; };
$("plain-file").onchange = e => { uploadRef("/upload_plain", e.target.files[0], "plain"); e.target.value = ""; };
$("vol").addEventListener("input", syncLabels);
$("reset").onclick = () => {
  $("blur").value = DEFAULTS.blur; $("thr").value = DEFAULTS.thr; $("area").value = DEFAULTS.area; $("vol").value = 1;
  $("maxarea").value = DEFAULTS.maxarea; $("bg").value = DEFAULTS.bg; $("edge").value = DEFAULTS.edge;
  document.querySelector("input[name=mode][value=" + DEFAULTS.mode + "]").checked = true;
  syncLabels(); post("/update_params", params());
};

/* ---------- Start / Pause: pauses the stream connections and stats polling ---------- */
$("toggle").onclick = () => {
  S.running = !S.running;
  $("toggle").innerHTML = S.running
    ? '<svg viewBox="0 0 24 24"><path d="M8 5v14M16 5v14"/></svg>Pause Scanner'
    : '<svg viewBox="0 0 24 24"><path d="M6 4l14 8-14 8z"/></svg>Start Scanner';
  document.querySelectorAll(".scr .live").forEach(d => d.classList.toggle("off", !S.running));
  S.running ? startStreams() : stopStreams();
  setConn(S.online);
};

/* ---------- Input source ---------- */
document.querySelectorAll("input[name=src]").forEach(r => r.onchange = async () => {
  S.source = r.value;
  $("drop").classList.toggle("show", S.source === "upload");
  $("drop-img").classList.toggle("show", S.source === "image");
  if (S.source === "camera") { await post("/set_source", { source: 0 }); startStreams(); }
});
const drop = $("drop");
drop.onclick = () => $("file").click();
drop.ondragover = e => { e.preventDefault(); drop.classList.add("over"); };
drop.ondragleave = () => drop.classList.remove("over");
drop.ondrop = e => { e.preventDefault(); drop.classList.remove("over"); if (e.dataTransfer.files[0]) setFile(e.dataTransfer.files[0]); };
$("file").onchange = e => e.target.files[0] && setFile(e.target.files[0]);
async function setFile(f) {
  if (!/\.(mp4|avi|mov)$/i.test(f.name)) { $("fname").textContent = "Unsupported type — use .mp4, .avi or .mov"; return; }
  S.fileName = f.name; $("fname").textContent = "Uploading " + f.name + "…";
  const fd = new FormData(); fd.append("file", f);
  const r = await post("/upload_video", fd, true);
  $("fname").textContent = r ? "✓ " + f.name : "✘ Upload failed — is the backend running?";
  if (r) startStreams();   // reconnect so the streams pick up the new video source
}

/* ---------- Image input: POST /upload_image (field "file"); the backend keeps it as one still frame ---------- */
const dropI = $("drop-img");
dropI.onclick = () => $("img-file").click();
dropI.ondragover = e => { e.preventDefault(); dropI.classList.add("over"); };
dropI.ondragleave = () => dropI.classList.remove("over");
dropI.ondrop = e => { e.preventDefault(); dropI.classList.remove("over"); if (e.dataTransfer.files[0]) setImage(e.dataTransfer.files[0]); };
$("img-file").onchange = e => e.target.files[0] && setImage(e.target.files[0]);
async function setImage(f) {
  if (!/\.(jpe?g|png)$/i.test(f.name)) { $("iname").textContent = "Unsupported type — use .jpg, .jpeg or .png"; return; }
  if (f.size > 15 * 1024 * 1024) { $("iname").textContent = "Image too large (max 15 MB)"; return; }
  S.fileName = f.name; $("iname").textContent = "Uploading " + f.name + "…";
  const fd = new FormData(); fd.append("file", f);
  const r = await post("/upload_image", fd, true);
  $("iname").textContent = r ? "✓ " + f.name : "✘ Upload failed — is the backend running?";
  if (r) startStreams();
}

/* ---------- Live stats: GET /stats -> { live_count, avg_count, danger_level } ---------- */
setInterval(async () => {
  if (!S.running) return;
  try {
    const r = await fetch(API_BASE_URL + "/stats", { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const d = await r.json();
    S.live = +d.live_count || 0; S.avg = +d.avg_count || 0; S.fibers = +d.fibers || 0; S.fragments = +d.fragments || 0;
    if (d.has_bg !== undefined && (S.bg !== !!d.has_bg || S.plain !== !!d.has_plain)) { S.bg = !!d.has_bg; S.plain = !!d.has_plain; refStatus(); }
    S.level = normLevel(d.danger_level, S.avg);
    setConn(true); render();
  } catch (e) { setConn(false); }
}, 500);

function render() {
  const R = REC[S.level];
  const ml = $("m-live");
  if (ml.textContent != S.live) { ml.textContent = S.live; ml.classList.remove("bump"); void ml.offsetWidth; ml.classList.add("bump"); }
  $("m-avg").textContent = S.avg.toFixed(1);
  const gb = $("gauge").firstElementChild; gb.style.width = Math.min(100, S.avg / 30 * 100) + "%"; gb.style.background = R.c;
  $("m-badge").innerHTML = '<span class="ic">' + R.ic + "</span>" + R.lbl;
  $("m-badge").className = "badge " + R.cls;
  renderReport();
}

/* ---------- Report: live on-page preview + styled downloads ---------- */
const esc = t => String(t).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const getVol = () => Math.max(0.1, +$("vol").value || 1);
function conc() { const v = getVol(); return { v, pml: S.avg / v, pl: S.avg / v * 1000 }; }
function settingsRows() {
  const p = params();
  return [
    ["Input source", S.source === "upload" ? "Uploaded video" + (S.fileName ? " · " + S.fileName : "") : S.source === "image" ? "Uploaded image" + (S.fileName ? " · " + S.fileName : "") : "Live camera feed (device 0)"],
    ["Gaussian blur kernel", p.blur + " × " + p.blur + " px"],
    ["Detection mode", p.mode],
    ["Contrast threshold", p.threshold === 0 ? "Auto" : p.threshold + " / 255"],
    ["Particle size range", p.min_area + " – " + p.max_area + " px²"],
    ["Background filter size", p.bg_size + " px"],
    ["Edge sharpness minimum", p.edge_min],
    ["Reference frames", "Background: " + (S.bg ? "yes" : "no") + " · Plain: " + (S.plain ? "yes" : "no")],
    ["Morphology (live)", S.fibers + " fibers · " + S.fragments + " fragments"],
    ["Imaged sample volume", getVol().toFixed(1) + " mL"],
    ["Averaging window", S.source === "image" ? "Single image (one frame)" : "30 frames"],
    ["Detection pipeline", "Background subtraction → Gaussian blur → Top-hat filter → Threshold → Size and edge-sharpness filters (OpenCV)"],
    ["Backend", "FastAPI · MJPEG streams"]
  ];
}
function renderReport() {
  const R = REC[S.level], m = conc();
  $("rp-haz").style.borderLeftColor = R.c;
  $("rp-badge").className = "badge " + R.cls; $("rp-badge").innerHTML = '<span class="ic">' + R.ic + "</span>" + R.lbl;
  $("rp-pml").textContent = m.pml.toFixed(1); $("rp-pl").textContent = Math.round(m.pl).toLocaleString();
  $("rp-avg").textContent = S.avg.toFixed(1); $("rp-live").textContent = S.live; $("rp-fib").textContent = S.fibers; $("rp-frag").textContent = S.fragments; $("rp-vol").textContent = m.v.toFixed(1) + " mL";
  $("rp-rec").textContent = R.t; $("rp-time").textContent = new Date().toLocaleString();
  $("rp-tbl").innerHTML = settingsRows().map(([a, b]) => "<tr><th>" + a + "</th><td>" + esc(b) + "</td></tr>").join("");
}
function snap(id) {   // grab the current MJPEG frame (same origin, so the canvas is not tainted)
  try { const i = $(id); if (!i.naturalWidth) return null; const c = document.createElement("canvas"); c.width = i.naturalWidth; c.height = i.naturalHeight; c.getContext("2d").drawImage(i, 0, 0); return c.toDataURL("image/jpeg", .75); } catch (e) { return null; }
}
function buildReportHTML() {
  const R = REC[S.level], m = conc(), now = new Date();
  const id = "POMS-" + now.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  const col = { safe: "#2F7D4F", mod: "#C98A1B", crit: "#B3261E" }[S.level];
  const rows = settingsRows().map(([a, b]) => "<tr><th>" + a + "</th><td>" + esc(b) + "</td></tr>").join("");
  const shots = [["Normal detection (AR HUD)", snap("normal-feed")], ["Binary threshold mask", snap("processed-feed")]].filter(x => x[1]);
  const shotsHTML = shots.length ? "<h2>Captured frames</h2><div class='shots'>" + shots.map(x => "<figure><img src='" + x[1] + "'><figcaption>" + x[0] + "</figcaption></figure>").join("") + "</div>" : "";
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${id}</title><style>
@page{margin:10mm}*{box-sizing:border-box}body{margin:0;background:#E2D9C8;font-family:Georgia,serif;color:#0B192C;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.page{max-width:860px;margin:24px auto;background:#FAF6EE;box-shadow:0 6px 30px rgba(11,25,44,.25)}
header{background:#132743;color:#FAF6EE;padding:26px 34px;display:flex;justify-content:space-between;align-items:center;border-bottom:4px solid #E2D9C8}
small{font:700 10px Arial,sans-serif;letter-spacing:.22em;text-transform:uppercase}header small{opacity:.7;display:block}
h1{margin:2px 0;font-size:38px;letter-spacing:.2em}header p{margin:0;font-style:italic;font-size:13px;opacity:.85}
.meta{text-align:right;font-family:Menlo,Consolas,monospace}.meta b{display:block;font-size:15px;margin:3px 0}.meta span{font-size:11px;opacity:.75}
main{padding:28px 34px}.top{display:grid;grid-template-columns:1fr 1.3fr;gap:16px}
.haz{background:#F2ECE1;border-left:6px solid ${col};padding:18px 20px}.haz small{color:#243B55}
.badge{display:inline-block;margin-top:12px;padding:10px 18px;background:${col};color:#fff;font:700 18px Arial,sans-serif;letter-spacing:.08em}
.conc{background:#0B192C;color:#FAF6EE;padding:18px 22px}.conc small{color:#E2D9C8}.conc b{display:block;font:700 46px/1.15 Menlo,Consolas,monospace}.conc em{font-size:18px;font-style:normal;opacity:.8}.conc span{font-size:13px;opacity:.85}
.kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin:16px 0}.kpis div{border:1px solid #E2D9C8;padding:12px 14px}.kpis small{color:#243B55}.kpis b{display:block;font:700 22px Menlo,Consolas,monospace;margin-top:4px}
h2{margin:26px 0 8px;font:700 11px Arial,sans-serif;letter-spacing:.18em;text-transform:uppercase;color:#243B55;border-bottom:2px solid #0B192C;padding-bottom:6px}
.rec{border:1px solid #E2D9C8;border-left:5px solid #0B192C;padding:14px 18px;margin:0;font-size:15px}
table{width:100%;border-collapse:collapse;font-size:13px}th{text-align:left;width:34%;background:#F2ECE1;color:#243B55;font:600 12px Arial,sans-serif;padding:9px 10px;border-bottom:1px solid #E2D9C8}td{padding:9px 12px;border-bottom:1px solid #E2D9C8;font-family:Menlo,Consolas,monospace}
.shots{display:grid;grid-template-columns:1fr 1fr;gap:14px}figure{margin:0}figure img{width:100%;display:block;background:#000;border:1px solid #243B55}figcaption{font:11px Arial,sans-serif;color:#243B55;margin-top:5px}
footer{background:#F2ECE1;border-top:1px solid #E2D9C8;padding:14px 34px;font:11px Arial,sans-serif;color:#243B55;display:flex;justify-content:space-between}
</style></head><body><div class="page">
<header><div><small>Team Ecosphere</small><h1>POMS</h1><p>Plastic Optical Microplastic Scanner</p></div><div class="meta"><small>Diagnostic Report</small><b>${id}</b><span>${now.toLocaleString()}</span></div></header>
<main><div class="top"><div class="haz"><small>Danger level</small><br><span class="badge">${R.ic} ${R.lbl}</span></div>
<div class="conc"><small>Particle concentration</small><b>${m.pml.toFixed(1)}<em> / mL</em></b><span>≈ ${Math.round(m.pl).toLocaleString()} particles per litre</span></div></div>
<div class="kpis"><div><small>30-frame average</small><b>${S.avg.toFixed(1)}</b></div><div><small>Instantaneous count</small><b>${S.live}</b></div><div><small>Imaged volume</small><b>${m.v.toFixed(1)} mL</b></div></div>
<h2>Recommended filtration</h2><p class="rec">${esc(R.t)}</p>
${shotsHTML}
<h2>Software &amp; optical settings</h2><table>${rows}</table></main>
<footer><span>Generated by POMS · Team Ecosphere</span><span>Concentration = 30-frame average count ÷ imaged sample volume</span></footer>
</div></body></html>`;
}
function saveFile(content, type, ext) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = "POMS_report_" + new Date().toISOString().replace(/[:.]/g, "-") + "." + ext;
  a.click(); URL.revokeObjectURL(a.href);
}
$("dl-html").onclick = () => saveFile(buildReportHTML(), "text/html", "html");
$("dl-pdf").onclick = () => {
  const w = window.open("", "_blank");
  if (!w) { alert("Please allow pop-ups to print the report."); return; }
  w.document.write(buildReportHTML()); w.document.close(); setTimeout(() => w.print(), 500);
};
$("dl-txt").onclick = () => {
  const R = REC[S.level], m = conc();
  saveFile(["POMS DIAGNOSTIC REPORT — Team Ecosphere", "Timestamp: " + new Date().toLocaleString(), "",
    "Danger level: " + R.lbl, "Particles per mL: " + m.pml.toFixed(1), "Particles per litre: " + Math.round(m.pl),
    "30-frame average: " + S.avg.toFixed(2), "Instantaneous count: " + S.live, "", "Recommended: " + R.t, "", "SOFTWARE INFO",
    ...settingsRows().map(([a, b]) => a + ": " + b)].join("\n"), "text/plain", "txt");
};

/* ---------- Interactive hero particle field (decorative, independent of the streams) ---------- */
(() => {
  const cv = $("hc"), g = cv.getContext("2d"), N = 460, m = { x: -99, y: -99 };
  const q = [...Array(34)].map(() => ({ x: rnd(60, 400), y: rnd(60, 400), vx: rnd(-.5, .5), vy: rnd(-.5, .5), r: rnd(2, 6), h: rnd(0, 360), ph: rnd(0, 6) }));
  const mv = e => { const b = cv.getBoundingClientRect(), p = e.touches ? e.touches[0] : e; m.x = (p.clientX - b.left) * N / b.width; m.y = (p.clientY - b.top) * N / b.height; };
  cv.onmousemove = cv.ontouchmove = mv; cv.onmouseleave = () => { m.x = -99; };
  cv.onclick = e => { mv(e); for (let i = 0; i < 6; i++) q.push({ x: m.x, y: m.y, vx: rnd(-2, 2), vy: rnd(-2, 2), r: rnd(2, 6), h: rnd(0, 360), ph: 0 }); while (q.length > 90) q.shift(); };
  (function f(t) {
    g.fillStyle = "#0B192C"; g.fillRect(0, 0, N, N); g.strokeStyle = "#243B55"; g.lineWidth = 1;
    for (let r = 60; r <= 220; r += 40) { g.beginPath(); g.arc(230, 230, r, 0, 6.28); g.stroke(); }
    g.beginPath(); g.moveTo(230, 10); g.lineTo(230, 450); g.moveTo(10, 230); g.lineTo(450, 230); g.stroke();
    const a = t / 2500; g.strokeStyle = "rgba(226,217,200,.4)"; g.beginPath();
    g.moveTo(230 + Math.cos(a) * 220, 230 + Math.sin(a) * 220); g.lineTo(230 - Math.cos(a) * 220, 230 - Math.sin(a) * 220); g.stroke();
    for (const p of q) {
      const dx = p.x - m.x, dy = p.y - m.y, d = Math.hypot(dx, dy) || 1;
      if (d < 90) { p.vx += dx / d * .12; p.vy += dy / d * .12; }
      p.vx = p.vx * .99 + rnd(-.03, .03); p.vy = p.vy * .99 + rnd(-.03, .03); p.x += p.vx; p.y += p.vy;
      const cx = p.x - 230, cy = p.y - 230, dd = Math.hypot(cx, cy); if (dd > 210) { p.vx -= cx / dd * .3; p.vy -= cy / dd * .3; }
      const gl = p.r * (3 + Math.sin(t / 300 + p.ph)) + (d < 90 ? 10 : 0), gr = g.createRadialGradient(p.x, p.y, 0, p.x, p.y, gl);
      gr.addColorStop(0, "#FAF6EE"); gr.addColorStop(.35, `hsla(${200 + p.h / 8},70%,75%,.55)`); gr.addColorStop(1, "rgba(11,25,44,0)");
      g.fillStyle = gr; g.beginPath(); g.arc(p.x, p.y, gl, 0, 6.28); g.fill();
      if (d < 90) { g.strokeStyle = "#3ddc84"; g.strokeRect(p.x - p.r - 5, p.y - p.r - 5, 2 * p.r + 10, 2 * p.r + 10); }
    }
    requestAnimationFrame(f);
  })(0);
})();

/* ---------- Icon chips + reveal-on-scroll ---------- */
document.querySelectorAll(".chip").forEach(c => c.onclick = () => {
  document.querySelectorAll(".chip").forEach(x => x.classList.remove("on"));
  c.classList.add("on"); $("chipinfo").textContent = c.dataset.t;
});
const io = new IntersectionObserver(es => es.forEach(e => e.isIntersecting && e.target.classList.add("in")), { threshold: .1 });
document.querySelectorAll(".step,.chips,.panel,.scr,.card").forEach(el => { el.classList.add("rv"); io.observe(el); });

/* ---------- Boot: push the slider values to the backend so both start in sync ---------- */
syncLabels(); render(); setConn(false);
post("/update_params", params());
