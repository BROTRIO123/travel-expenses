// Document scanner, fully on-device: find the paper, straighten it (perspective correction),
// apply a "scanned document" filter and wrap the result in a one-page PDF.
import { loadImage } from "./ocr.js";

/* ---------------- detection ---------------- */
// Paper is usually brighter than what is around it. Threshold a small copy (Otsu), take the largest
// bright region and use its extreme points as corners. If that fails, return a default frame.
export function detectQuad(canvas) {
  const W = canvas.width, H = canvas.height;
  const k = Math.min(1, 360 / Math.max(W, H));
  const w = Math.max(8, Math.round(W * k)), h = Math.max(8, Math.round(H * k));
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.filter = "blur(1.5px)";
  ctx.drawImage(canvas, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const g = new Uint8Array(w * h), hist = new Array(256).fill(0);
  for (let i = 0; i < w * h; i++) { const v = (d[i * 4] * 299 + d[i * 4 + 1] * 587 + d[i * 4 + 2] * 114) / 1000 | 0; g[i] = v; hist[v]++; }
  // Otsu
  let sum = 0; for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sB = 0, wB = 0, best = 0, thr = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue;
    const wF = w * h - wB; if (!wF) break;
    sB += t * hist[t];
    const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) ** 2;
    if (v > best) { best = v; thr = t; }
  }
  const fallback = { quad: defaultQuad(W, H), found: false };
  // If most of the border is bright, the background is brighter than (or as bright as) the paper: give up.
  let bright = 0, border = 0;
  for (let x = 0; x < w; x++) { border += 2; bright += (g[x] > thr) + (g[(h - 1) * w + x] > thr); }
  for (let y = 0; y < h; y++) { border += 2; bright += (g[y * w] > thr) + (g[y * w + w - 1] > thr); }
  if (bright / border > 0.55) return fallback;

  // largest bright connected component
  const lab = new Int32Array(w * h); let bestLab = 0, bestSize = 0, cur = 0;
  const stack = new Int32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    if (g[i] <= thr || lab[i]) continue;
    cur++; let sp = 0, size = 0; stack[sp++] = i; lab[i] = cur;
    while (sp) {
      const p = stack[--sp]; size++;
      const x = p % w, y = (p / w) | 0;
      if (x > 0 && !lab[p - 1] && g[p - 1] > thr) { lab[p - 1] = cur; stack[sp++] = p - 1; }
      if (x < w - 1 && !lab[p + 1] && g[p + 1] > thr) { lab[p + 1] = cur; stack[sp++] = p + 1; }
      if (y > 0 && !lab[p - w] && g[p - w] > thr) { lab[p - w] = cur; stack[sp++] = p - w; }
      if (y < h - 1 && !lab[p + w] && g[p + w] > thr) { lab[p + w] = cur; stack[sp++] = p + w; }
    }
    if (size > bestSize) { bestSize = size; bestLab = cur; }
  }
  if (bestSize < 0.04 * w * h || bestSize > 0.97 * w * h) return fallback;

  let tl, tr, br, bl, sTL = Infinity, sBR = -Infinity, sTR = -Infinity, sBL = Infinity;
  for (let i = 0; i < w * h; i++) {
    if (lab[i] !== bestLab) continue;
    const x = i % w, y = (i / w) | 0, a = x + y, b = x - y;
    if (a < sTL) { sTL = a; tl = [x, y]; }
    if (a > sBR) { sBR = a; br = [x, y]; }
    if (b > sTR) { sTR = b; tr = [x, y]; }
    if (b < sBL) { sBL = b; bl = [x, y]; }
  }
  const quad = [tl, tr, br, bl].map(([x, y]) => [Math.min(W, Math.max(0, (x + 0.5) / k)), Math.min(H, Math.max(0, (y + 0.5) / k))]);
  if (polyArea(quad) < 0.04 * W * H) return fallback;
  return { quad, found: true };
}

const defaultQuad = (W, H) => { const m = 0.06; return [[W * m, H * m], [W * (1 - m), H * m], [W * (1 - m), H * (1 - m)], [W * m, H * (1 - m)]]; };
function polyArea(q) { let a = 0; for (let i = 0; i < 4; i++) { const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % 4]; a += x1 * y2 - x2 * y1; } return Math.abs(a) / 2; }
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/* ---------------- perspective correction ---------------- */
// Homography mapping the output rectangle onto the source quad (solved with Gaussian elimination).
function homography(dst, src) {
  const A = [], B = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = dst[i], [u, v] = src[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); B.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); B.push(v);
  }
  for (let c = 0; c < 8; c++) {
    let p = c; for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]]; [B[c], B[p]] = [B[p], B[c]];
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k];
      B[r] -= f * B[c];
    }
  }
  return B.map((b, i) => b / A[i][i]);
}

export function warp(src, quad, maxPixels = 2.0e6) {
  const [tl, tr, br, bl] = quad;
  let W = Math.max(dist(tl, tr), dist(bl, br)), H = Math.max(dist(tl, bl), dist(tr, br));
  const k = Math.min(1, Math.sqrt(maxPixels / (W * H)));
  W = Math.max(1, Math.round(W * k)); H = Math.max(1, Math.round(H * k));
  const h = homography([[0, 0], [W, 0], [W, H], [0, H]], quad);
  const sw = src.width, sh = src.height;
  const sd = src.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, sw, sh).data;
  const out = document.createElement("canvas"); out.width = W; out.height = H;
  const octx = out.getContext("2d");
  const od = octx.createImageData(W, H), o = od.data;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const X = x + 0.5, Y = y + 0.5, z = h[6] * X + h[7] * Y + 1;
      let u = (h[0] * X + h[1] * Y + h[2]) / z - 0.5, v = (h[3] * X + h[4] * Y + h[5]) / z - 0.5;
      u = Math.min(sw - 1.001, Math.max(0, u)); v = Math.min(sh - 1.001, Math.max(0, v));
      const x0 = u | 0, y0 = v | 0, fx = u - x0, fy = v - y0;
      const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4, j = (y * W + x) * 4;
      for (let c = 0; c < 3; c++)
        o[j + c] = (sd[i00 + c] * (1 - fx) + sd[i10 + c] * fx) * (1 - fy) + (sd[i01 + c] * (1 - fx) + sd[i11 + c] * fx) * fy;
      o[j + 3] = 255;
    }
  }
  octx.putImageData(od, 0, 0);
  return out;
}

/* ---------------- filters ---------------- */
// "doc": even out the lighting (divide by an estimate of the paper brightness), then boost contrast.
// "bw": same, then a hard threshold. "color": unchanged.
export function applyFilter(srcCanvas, mode) {
  const W = srcCanvas.width, H = srcCanvas.height;
  const out = document.createElement("canvas"); out.width = W; out.height = H;
  const ctx = out.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(srcCanvas, 0, 0);
  if (mode === "color") return out;
  const img = ctx.getImageData(0, 0, W, H), p = img.data;
  const g = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) g[i] = 0.299 * p[i * 4] + 0.587 * p[i * 4 + 1] + 0.114 * p[i * 4 + 2];
  // background: block maximum on a coarse grid, smoothed, then upscaled with bilinear interpolation
  const B = Math.max(8, Math.round(Math.max(W, H) / 40));
  const gw = Math.ceil(W / B), gh = Math.ceil(H / B);
  let grid = new Float32Array(gw * gh);
  for (let by = 0; by < gh; by++) for (let bx = 0; bx < gw; bx++) {
    const vals = [];
    for (let y = by * B; y < Math.min(H, by * B + B); y += 2) for (let x = bx * B; x < Math.min(W, bx * B + B); x += 2) vals.push(g[y * W + x]);
    vals.sort((a, b) => a - b);
    grid[by * gw + bx] = vals[Math.floor(vals.length * 0.9)] || 255;
  }
  for (let pass = 0; pass < 2; pass++) {                       // smooth: 3x3 max then 3x3 mean
    const n = new Float32Array(gw * gh);
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
      let m = pass === 0 ? 0 : 0, cnt = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= gw || yy >= gh) continue;
        const v = grid[yy * gw + xx];
        if (pass === 0) m = Math.max(m, v); else { m += v; cnt++; }
      }
      n[y * gw + x] = pass === 0 ? m : m / cnt;
    }
    grid = n;
  }
  for (let y = 0; y < H; y++) {
    const gy = Math.min(gh - 1.001, Math.max(0, y / B - 0.5)), y0 = gy | 0, fy = gy - y0, y1 = Math.min(gh - 1, y0 + 1);
    for (let x = 0; x < W; x++) {
      const gx = Math.min(gw - 1.001, Math.max(0, x / B - 0.5)), x0 = gx | 0, fx = gx - x0, x1 = Math.min(gw - 1, x0 + 1);
      const bg = (grid[y0 * gw + x0] * (1 - fx) + grid[y0 * gw + x1] * fx) * (1 - fy) + (grid[y1 * gw + x0] * (1 - fx) + grid[y1 * gw + x1] * fx) * fy;
      let n = Math.min(1, g[y * W + x] / Math.max(40, bg));     // 1 = paper, lower = ink
      let v;
      if (mode === "bw") v = n < 0.72 ? 0 : 255;
      else { n = Math.min(1, Math.max(0, (n - 0.30) / (0.90 - 0.30))); v = 255 * Math.pow(n, 1.35); }
      const j = (y * W + x) * 4; p[j] = p[j + 1] = p[j + 2] = v;
    }
  }
  ctx.putImageData(img, 0, 0);
  return out;
}

/* ---------------- PDF ---------------- */
// A one-page PDF holding a JPEG (DCTDecode). Page width is A4 width; height follows the image.
export async function jpegToPdf(jpegBlob, w, h) {
  const jpg = new Uint8Array(await jpegBlob.arrayBuffer());
  const PW = 595.28, PH = Math.round(PW * h / w * 100) / 100;
  const enc = new TextEncoder(), parts = [], offsets = [];
  let len = 0;
  const push = x => { const b = typeof x === "string" ? enc.encode(x) : x; parts.push(b); len += b.length; };
  const obj = (n, body) => { offsets[n] = len; push(`${n} 0 obj\n${body}\nendobj\n`); };
  push("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`);
  offsets[4] = len;
  push(`4 0 obj\n<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`);
  push(jpg); push("\nendstream\nendobj\n");
  const content = `q ${PW} 0 0 ${PH} 0 0 cm /Im0 Do Q`;
  obj(5, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  obj(6, `<< /Producer (Travel Expenses) /CreationDate (D:${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z) >>`);
  const xref = len;
  push(`xref\n0 7\n0000000000 65535 f \n${offsets.slice(1).map(o => String(o).padStart(10, "0") + " 00000 n \n").join("")}`);
  push(`trailer\n<< /Size 7 /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts, { type: "application/pdf" });
}

/* ---------------- UI ---------------- */
const FILTERS = [["doc", "מסמך"], ["bw", "שחור-לבן"], ["color", "צבע"]];

// Opens the scanner over the page. Resolves with { pdf, jpeg } or null if the user cancels.
export async function scanDocument(file) {
  const img = await loadImage(file);
  // work on a copy of at most ~8 MP to keep memory reasonable on phones
  const k0 = Math.min(1, Math.sqrt(8e6 / (img.width * img.height)));
  let src = document.createElement("canvas");
  src.width = Math.round(img.width * k0); src.height = Math.round(img.height * k0);
  src.getContext("2d").drawImage(img, 0, 0, src.width, src.height);
  let { quad, found } = detectQuad(src);
  let filter = localStorage.getItem("te.scanFilter") || "doc";

  const ov = document.createElement("div");
  ov.className = "scanner";
  document.body.appendChild(ov);
  document.body.classList.add("noscroll");
  const close = v => { ov.remove(); document.body.classList.remove("noscroll"); return v; };

  return new Promise(resolve => {
    let warped = null;

    const stepCrop = () => {
      ov.innerHTML = `
        <div class="sc-top"><b>חיתוך הקבלה</b><span class="small">${found ? "גרור את הפינות אם צריך" : "לא זוהו גבולות. גרור את הפינות לקצוות הנייר"}</span></div>
        <div class="sc-stage"><canvas></canvas><svg></svg></div>
        <div class="sc-bar">
          <button class="btn ghost" data-a="cancel">ביטול</button>
          <button class="btn ghost" data-a="rotate" title="סובב">⟳ סובב</button>
          <button class="btn ghost" data-a="full">כל התמונה</button>
          <button class="btn primary" data-a="next">המשך</button>
        </div>`;
      const stage = ov.querySelector(".sc-stage"), cv = ov.querySelector("canvas"), svg = ov.querySelector("svg");
      // Size the picture to the stage's inner box (without padding) and give the canvas an explicit CSS size,
      // so the picture and the corner handles always use the same scale.
      const fit = () => {
        const cs = getComputedStyle(stage);
        const w = stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        const h = stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
        const s = Math.max(0.01, Math.min(w / src.width, h / src.height));
        const cw = Math.round(src.width * s), ch = Math.round(src.height * s), dpr = Math.min(2, window.devicePixelRatio || 1);
        cv.width = Math.round(cw * dpr); cv.height = Math.round(ch * dpr);
        cv.style.width = cw + "px"; cv.style.height = ch + "px";
        cv.getContext("2d").drawImage(src, 0, 0, cv.width, cv.height);
        svg.setAttribute("width", cw); svg.setAttribute("height", ch);
        svg.style.left = cv.offsetLeft + "px"; svg.style.top = cv.offsetTop + "px";
        return s;
      };
      let s = fit();
      const draw = () => {
        const pts = quad.map(([x, y]) => [x * s, y * s]);
        svg.innerHTML = `<polygon points="${pts.map(p => p.join(",")).join(" ")}" class="sc-poly"/>` +
          pts.map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="22" class="sc-hit" data-i="${i}"/><circle cx="${x}" cy="${y}" r="9" class="sc-dot"/>`).join("");
      };
      draw();
      let drag = -1;
      svg.onpointerdown = e => { const i = e.target.dataset?.i; if (i == null) return; drag = +i; svg.setPointerCapture(e.pointerId); e.preventDefault(); };
      svg.onpointermove = e => {
        if (drag < 0) return;
        const r = svg.getBoundingClientRect();
        quad[drag] = [Math.min(src.width, Math.max(0, (e.clientX - r.left) / s)), Math.min(src.height, Math.max(0, (e.clientY - r.top) / s))];
        draw();
      };
      svg.onpointerup = svg.onpointercancel = () => { drag = -1; };
      window.onresize = () => { s = fit(); draw(); };
      // iPhone reports the new size a moment after rotating
      requestAnimationFrame(() => { s = fit(); draw(); });
      ov.querySelector(".sc-bar").onclick = e => {
        const a = e.target.closest("button")?.dataset.a;
        if (a === "cancel") { window.onresize = null; resolve(close(null)); }
        if (a === "full") { quad = [[0, 0], [src.width, 0], [src.width, src.height], [0, src.height]]; draw(); }
        if (a === "rotate") {
          const r = document.createElement("canvas"); r.width = src.height; r.height = src.width;
          const c = r.getContext("2d"); c.translate(r.width, 0); c.rotate(Math.PI / 2); c.drawImage(src, 0, 0);
          src = r; ({ quad, found } = detectQuad(src)); stepCrop();
        }
        if (a === "next") { window.onresize = null; warped = warp(src, orderQuad(quad)); stepFilter(); }
      };
    };

    const stepFilter = () => {
      ov.innerHTML = `
        <div class="sc-top"><b>תצוגה מקדימה</b></div>
        <div class="sc-stage"><img alt="קבלה סרוקה"></div>
        <div class="sc-filters">${FILTERS.map(([id, he]) => `<button class="btn ${id === filter ? "primary" : "ghost"}" data-f="${id}">${he}</button>`).join("")}</div>
        <div class="sc-bar">
          <button class="btn ghost" data-a="back">חזרה לחיתוך</button>
          <button class="btn primary" data-a="save">✓ השתמש בסריקה</button>
        </div>`;
      const im = ov.querySelector("img");
      let result = null;
      const render = () => { result = applyFilter(warped, filter); im.src = result.toDataURL("image/jpeg", 0.8); };
      render();
      ov.querySelector(".sc-filters").onclick = e => {
        const f = e.target.closest("button")?.dataset.f; if (!f) return;
        filter = f; localStorage.setItem("te.scanFilter", f);
        ov.querySelectorAll(".sc-filters button").forEach(b => b.className = "btn " + (b.dataset.f === f ? "primary" : "ghost"));
        render();
      };
      ov.querySelector(".sc-bar").onclick = async e => {
        const a = e.target.closest("button")?.dataset.a;
        if (a === "back") stepCrop();
        if (a === "save") {
          const jpeg = await new Promise(r => result.toBlob(r, "image/jpeg", filter === "color" ? 0.78 : 0.72));
          const pdf = await jpegToPdf(jpeg, result.width, result.height);
          resolve(close({ pdf, jpeg }));
        }
      };
    };

    stepCrop();
  });
}

// Make sure corners are in tl, tr, br, bl order even if the user dragged them across each other
function orderQuad(q) {
  const cx = q.reduce((a, p) => a + p[0], 0) / 4, cy = q.reduce((a, p) => a + p[1], 0) / 4;
  const s = [...q].sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  // atan2 order starts at the left (-pi); rotate so the point with the smallest x+y is first
  let i0 = 0; s.forEach((p, i) => { if (p[0] + p[1] < s[i0][0] + s[i0][1]) i0 = i; });
  return [...s.slice(i0), ...s.slice(0, i0)];
}
