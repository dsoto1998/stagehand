// ─── WAVEFORM RENDERER ───────────────────────────────────────
// Colours follow the theme: the accent and card colours are read from the
// CSS variables (--accent, --bg-card, --bg-base) at draw time.
function _cssRgb(name, fallback) {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const m = /^#([0-9a-f]{6})$/i.exec(v);
    if (m) {
      const n = parseInt(m[1], 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
  } catch (_) { /* no DOM (tests) */ }
  return fallback;
}
const _accent = () => _cssRgb('--accent', [0, 150, 199]);
const _rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
function _bgGradient(ctx, H) {
  const top = _cssRgb('--bg-card', [30, 30, 42]);
  const bot = _cssRgb('--bg-base', [10, 10, 18]);
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, _rgba(top, 0.8));
  bg.addColorStop(1, _rgba(bot, 0.8));
  return bg;
}

/** Device pixels per CSS pixel for `canvas`: the screen's devicePixelRatio
 * times any CSS zoom on its ancestors (Settings → Display → scale). Canvases
 * are backed at this density so they stay sharp on Retina / scaled displays. */
export function canvasScale(canvas) {
  const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  let zoom = 1;
  try {
    const w = canvas?.offsetWidth;
    const r = canvas?.getBoundingClientRect?.().width;
    if (w > 0 && r > 0) zoom = r / w;
  } catch (_) { /* no DOM (tests) */ }
  const s = dpr * zoom;
  return Number.isFinite(s) && s > 0 ? Math.min(4, s) : 1;
}

// peaks: Float32Array or Array of 600 max-abs amplitude values (0–1) from Rust
export function renderWaveform(canvas, peaks) {
  const ctx = canvas.getContext('2d');
  const W = canvas.offsetWidth || 600;
  const H = canvas.offsetHeight || 52;
  const s = canvasScale(canvas);
  canvas.width = Math.round(W * s);
  canvas.height = Math.round(H * s);
  ctx.setTransform(s, 0, 0, s, 0, 0);

  const mid = H / 2;

  ctx.clearRect(0, 0, W, H);

  // No peaks yet — render flat loading state
  if (!peaks || peaks.length === 0) {
    ctx.fillStyle = _bgGradient(ctx, H);
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = _rgba(_accent(), 0.15);
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 4]);
    ctx.beginPath();
    ctx.moveTo(0, mid);
    ctx.lineTo(W, mid);
    ctx.stroke();
    ctx.setLineDash([]);
    return;
  }

  // Background gradient
  ctx.fillStyle = _bgGradient(ctx, H);
  ctx.fillRect(0, 0, W, H);

  // Waveform — peaks are already reduced max-abs per bucket
  const n = peaks.length;
  const acc = _accent();
  const cols = Math.round(W * s);   // one bar per device pixel
  const bw = W / cols;
  for (let c = 0; c < cols; c++) {
    const i = c * bw;
    const bucketIdx = Math.floor(c / cols * n);
    const amp = peaks[bucketIdx] || 0;
    const yMax = mid - amp * mid * 0.9;
    const yMin = mid + amp * mid * 0.9;
    const bright = Math.min(1, amp * 4);
    const k = 0.37 + bright * 0.63;  // dim quiet bars, full accent on loud ones
    ctx.fillStyle = _rgba(acc.map(c => Math.round(c * k)), 0.5 + bright * 0.5);
    ctx.fillRect(i, yMax, bw, Math.max(1 / s, yMin - yMax));
  }

  // Center line
  ctx.strokeStyle = _rgba(acc, 0.1);
  ctx.lineWidth = 1;
  ctx.setLineDash([2, 4]);
  ctx.beginPath();
  ctx.moveTo(0, mid);
  ctx.lineTo(W, mid);
  ctx.stroke();
  ctx.setLineDash([]);
}

// ─── PLAYER WAVEFORM (two-layer approach) ────────────────────
//
// Rendering the two-tone waveform per-pixel on every mousemove/rAF frame
// means ~800 fillStyle + fillRect pairs = 1600 canvas ops/frame. Instead:
//
//   buildWaveformLayers()  — called ONCE when peaks change or canvas resizes.
//                            Produces two pre-rendered offscreen canvases:
//                            `dim`   = full waveform in unplayed colour
//                            `bright`= full waveform in played colour
//
//   renderPlayerWaveform() — called per frame. Composites the two layers with
//                            a single clip rect. ~7 ops instead of 1600.

function _makeCanvas(W, H) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(W, H);
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  return c;
}

// Returns { dim, bright, W, H, s } or null when no peaks / zero dimensions.
// W/H are CSS pixels; the layers are backed at `s` device pixels per CSS pixel.
export function buildWaveformLayers(peaks, W, H, s = 1) {
  if (!peaks || !peaks.length || W <= 0 || H <= 0) return null;

  const PW = Math.round(W * s), PH = Math.round(H * s);
  const dim    = _makeCanvas(PW, PH);
  const bright = _makeCanvas(PW, PH);
  const ctxD   = dim.getContext('2d');
  const ctxB   = bright.getContext('2d');

  // Drawn in device pixels: one bar per device pixel column.
  const mid  = PH / 2;
  const pad  = Math.round(PH * 0.18);
  const maxH = PH - pad * 2;
  const n    = peaks.length;

  // Set colour once each — not inside the loop — then only draw geometry.
  const acc = _accent();
  ctxD.fillStyle = _rgba(acc, 0.28);
  ctxB.fillStyle = _rgba(acc, 1);

  for (let i = 0; i < PW; i++) {
    const amp = peaks[Math.floor(i / PW * n)] || 0;
    const h   = Math.max(1, amp * maxH * 0.9);
    const y   = mid - h * 0.5;
    ctxD.fillRect(i, y, 1, h);
    ctxB.fillRect(i, y, 1, h);
  }

  return { dim, bright, W, H, s };
}

// Fast composite — draws dim layer full-width then clips bright layer to played region.
// layers: result of buildWaveformLayers(), or null for the flat-line fallback.
export function renderPlayerWaveform(canvas, layers, progress, W, H) {
  W = W || canvas.offsetWidth || 600;
  H = H || canvas.offsetHeight || 36;
  const s  = layers?.s || canvasScale(canvas);
  const PW = Math.round(W * s), PH = Math.round(H * s);

  if (canvas.width !== PW || canvas.height !== PH) {
    canvas.width = PW;
    canvas.height = PH;
  }

  const ctx     = canvas.getContext('2d');
  ctx.setTransform(s, 0, 0, s, 0, 0);
  const playedX = Math.round(progress * PW) / s;  // snap to a device pixel
  ctx.clearRect(0, 0, W, H);

  // If layers are stale (built at a different size), fall back to flat line
  // until _rebuildWaveformLayers() produces fresh ones.
  if (!layers || layers.W !== W || layers.H !== H) {
    const mid = H / 2;
    const acc = _accent();
    ctx.fillStyle = _rgba(acc, 0.15);
    ctx.fillRect(0, mid - 1, W, 2);
    if (playedX > 0) {
      ctx.fillStyle = _rgba(acc, 0.65);
      ctx.fillRect(0, mid - 1, playedX, 2);
    }
    return;
  }

  // Unplayed background — full width, one drawImage call.
  ctx.drawImage(layers.dim, 0, 0, W, H);

  // Played overlay — clip to [0, playedX] then blit bright layer.
  if (playedX > 0) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, playedX, H);
    ctx.clip();
    ctx.drawImage(layers.bright, 0, 0, W, H);
    ctx.restore();
  }
}
