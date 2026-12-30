// ─── Volume normalization ────────────────────────────────────
// Every song is measured once (integrated loudness, EBU R128 / BS.1770, plus its
// sample peak; Rust `audio_measure_loudness`) and saved on its track record as
// `loudness: { lufs, peak }`. While normalization is on, the engine plays each
// song at a gain that brings it to TARGET_LUFS (`audio_set_track_gain`; a Perform
// segue hands the next song's gain to `audio_queue_next`). The gain never pushes a
// song's peak past full scale, so a quiet song with sharp peaks may stay a little
// under the target rather than clip.
import { invoke } from './tauri-api.js';
import * as LibraryManager from './library-manager.js';

export const TARGET_LUFS = -14;
const ENABLED_KEY = 'stagehand_normalize';
const MAX_GAIN = 4;     // +12 dB
const MIN_GAIN = 0.05;  // -26 dB

/** Linear gain that brings a song measured at `lufs` (peak `peak`, linear) to `target`. */
export function normGain(lufs, peak, target = TARGET_LUFS) {
  if (!Number.isFinite(lufs)) return 1;
  let g = Math.pow(10, (target - lufs) / 20);
  if (peak > 0) g = Math.min(g, 1 / peak);
  return Math.max(MIN_GAIN, Math.min(MAX_GAIN, g));
}

const info = new Map();   // trackId -> { lufs, peak }
let currentId = null;     // the song the engine has loaded
let scanning = false;
const queue = [];         // { id, path }
let onMeasuredCb = null;

const store = () => globalThis.localStorage ?? null;

export function isNormalizeOn() { return store()?.getItem(ENABLED_KEY) !== 'off'; }

export function setNormalizeOn(on) {
  store()?.setItem(ENABLED_KEY, on ? 'on' : 'off');
  if (currentId) applyGain(currentId);
}

/** Gain for a song right now (1 when off or not measured yet). */
export function gainFor(trackId) {
  if (!isNormalizeOn()) return 1;
  const m = info.get(trackId);
  return m ? normGain(m.lufs, m.peak) : 1;
}

/** `trackId` is about to play: send its gain, and measure it next if it hasn't been. */
export function applyGain(trackId) {
  currentId = trackId;
  const sent = invoke('audio_set_track_gain', { gain: gainFor(trackId) }).catch(() => {});
  if (!info.has(trackId)) {
    const i = queue.findIndex(q => q.id === trackId);
    if (i > 0) queue.unshift(...queue.splice(i, 1));
  }
  return sent;
}

/** A Perform segue switched the engine to `trackId` (its gain was sent with the queue). */
export function noteCurrent(trackId) { currentId = trackId; }

/** Seed from saved track records and queue every song not measured yet. */
export function initLoudness(tracks, { onMeasured } = {}) {
  onMeasuredCb = onMeasured || null;
  for (const t of tracks) {
    if (t.loudness && 'peak' in t.loudness) info.set(t.id, t.loudness);
    else if (t.filePath) queue.push({ id: t.id, path: t.filePath });
  }
  runScan();
}

/** Measure one song soon (e.g. just imported, or about to play), ahead of the rest. */
export function measureSoon(track) {
  if (!track?.filePath || info.has(track.id)) return;
  const i = queue.findIndex(q => q.id === track.id);
  if (i >= 0) queue.splice(i, 1);
  queue.unshift({ id: track.id, path: track.filePath });
  runScan();
}

export function forget(trackId) {
  info.delete(trackId);
  const i = queue.findIndex(q => q.id === trackId);
  if (i >= 0) queue.splice(i, 1);
}

async function runScan() {
  if (scanning) return;
  scanning = true;
  try {
    while (queue.length) {
      const { id, path } = queue.shift();
      if (info.has(id)) continue;
      let m;
      try {
        m = await invoke('audio_measure_loudness', { path });
      } catch (e) {
        console.warn('[stagehand] loudness measure failed for', id, e);
        continue;
      }
      const loudness = { lufs: m.lufs ?? null, peak: m.peak ?? 0 };
      info.set(id, loudness);
      LibraryManager.saveMeta({ id, loudness }).catch(() => {});
      onMeasuredCb?.(id, loudness);
      if (id === currentId) applyGain(id);
      // Let playback and the UI breathe between songs (each decode is heavy).
      await new Promise(r => setTimeout(r, 250));
    }
  } finally {
    scanning = false;
  }
}
