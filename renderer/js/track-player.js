// ─── TRACK PLAYER (Tauri IPC proxy) ──────────────────────────
import { writeAudioTemp, invoke } from './tauri-api.js';
import * as LibraryManager from './library-manager.js';
import { applyGain } from './loudness.js';

const VOLUME_MULTIPLIER = 0.75;

// ─── Separated-guitar stems registry ─────────────────────────
// trackId -> { rest, guitar, level } for tracks whose guitar stem has been
// separated. loadFile() consults it, so every caller (library play, Perform)
// plays the stems with the song's saved guitar level without extra plumbing.
export const DEFAULT_GUITAR_LEVEL = 0.3;
const GUITAR_DEFAULT_KEY = 'stagehand_default_guitar_level';
export const stemsInfo = new Map();

/** The guitar level a separated song starts at until its own level is set
 * (Settings → Audio → Default guitar mix). 0–1, in 5% steps. */
export function getDefaultGuitarLevel() {
  const v = parseFloat(localStorage.getItem(GUITAR_DEFAULT_KEY));
  return Number.isFinite(v) && v >= 0 && v <= 1 ? v : DEFAULT_GUITAR_LEVEL;
}
export function setDefaultGuitarLevel(level) {
  const v = Math.max(0, Math.min(1, Math.round(level * 20) / 20));
  localStorage.setItem(GUITAR_DEFAULT_KEY, String(v));
  return v;
}

/** level null/undefined = follow the default guitar mix. */
export function registerStems(trackId, paths, level) {
  stemsInfo.set(trackId, { rest: paths.rest, guitar: paths.guitar, level: level ?? getDefaultGuitarLevel(), own: level != null });
}
export function unregisterStems(trackId) { stemsInfo.delete(trackId); }
export function hasStems(trackId) { return stemsInfo.has(trackId); }
export function getGuitarLevel(trackId) { return stemsInfo.get(trackId)?.level ?? getDefaultGuitarLevel(); }

// ─── Loading state ───────────────────────────────────────────
// Track ids whose audio is being decoded/started. The UI listens for the
// 'stagehand-loading' window event to show a spinner on the play buttons.
export const loadingTracks = new Set();
function setLoading(trackId, on) {
  const had = loadingTracks.has(trackId);
  if (on) loadingTracks.add(trackId); else loadingTracks.delete(trackId);
  if (had !== on && typeof window !== 'undefined' && window.dispatchEvent && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(new CustomEvent('stagehand-loading', { detail: { trackId, loading: on } }));
  }
}

/** Set (and apply live) the guitar level for a separated track: 0 = removed, 1 = original mix. */
export async function setGuitarLevel(trackId, level, own = true) {
  const s = stemsInfo.get(trackId);
  if (!s) return;
  s.level = Math.max(0, Math.min(1, level));
  s.own = own;
  await invoke('audio_set_guitar_level', { level: s.level }).catch(() => {});
}

export class TrackPlayer {
  constructor(trackId) {
    this.trackId  = trackId;
    this._loaded  = false;
    this.peaks    = null;
    this.isPlaying = false;
    this.pauseOffset = 0;
    this.duration = 0;
    this.semitones = 0;
    this.cents     = 0;
    this.volume   = 1.0;
    this._masterVolume = 1.0; // kept in sync by ui-controller master vol slider
    this.speed    = 1.0;
    this.loopEnabled = false;
    this.loopStart = 0;
    this.loopEnd   = 1;
    this._semitoneDebounce = null;
    this._speedDebounce    = null;
    // Kept for compatibility — driven by ui-controller event listeners, not set internally
    this.onProgress = null;
    this.onEnd      = null;
  }

  async loadFile(filePath, cachedMeta = null) {
    setLoading(this.trackId, true);
    try { return await this._loadFile(filePath, cachedMeta); }
    finally { setLoading(this.trackId, false); }
  }

  async _loadFile(filePath, cachedMeta) {
    // Separated track (guitar stem available): load the two stems instead and
    // mix them live in the engine. Falls back to the normal file if that fails
    // (e.g. the stem files were deleted).
    const stems = stemsInfo.get(this.trackId);
    if (stems) {
      try {
        const r = await invoke('audio_load_stems', { restPath: stems.rest, guitarPath: stems.guitar });
        await invoke('audio_set_guitar_level', { level: stems.level });
        this.duration = r.duration;
        this.peaks    = r.peaks?.length ? r.peaks : null;
        this._loaded  = true;
        this._stems   = true;
        return r;
      } catch (e) {
        console.warn('[stagehand] stems load failed, using original file:', e);
      }
    }
    this._stems = false;
    const invokeArgs = {
      trackId:          this.trackId,
      cachedPeaks:      cachedMeta?.peaks         ?? null,
      cachedDuration:   cachedMeta?.nativeDuration ?? null,
      cachedSampleRate: cachedMeta?.sampleRate     ?? null,
      keepFile:         true,
    };

    // Fast path: prefetch hit — no file read needed
    const isPrefetched = await invoke('audio_check_prefetch', { trackId: this.trackId });
    let result = null;
    if (isPrefetched) {
      // The entry can be evicted between the check and the load (cache is
      // size-bounded) — fall through to a normal file load instead of failing.
      try { result = await invoke('audio_load_file', { path: '', ...invokeArgs }); } catch { result = null; }
    }
    if (!result) {
      result = await invoke('audio_load_file', { path: filePath, ...invokeArgs });
    }

    this.duration = result.duration;
    this.peaks    = result.peaks?.length ? result.peaks : null;
    this._loaded  = true;

    if (!cachedMeta && result.peaks?.length) {
      LibraryManager.saveMeta({
        id: this.trackId,
        peaks: result.peaks,
        nativeDuration: result.duration,
        sampleRate: result.sample_rate,
      }).catch(() => {});
    }
    return result;
  }

  async loadBuffer(arrayBuffer, cachedMeta = null) {
    const invokeArgs = {
      trackId:          this.trackId,
      cachedPeaks:      cachedMeta?.peaks         ?? null,
      cachedDuration:   cachedMeta?.nativeDuration ?? null,
      cachedSampleRate: cachedMeta?.sampleRate     ?? null,
    };

    // Fast path: prefetch hit
    let result = null;
    const isPrefetched = await invoke('audio_check_prefetch', { trackId: this.trackId });
    if (isPrefetched) {
      result = await invoke('audio_load_file', { path: '', ...invokeArgs });
    }
    if (!result) {
      const path = await writeAudioTemp(arrayBuffer);
      result = await invoke('audio_load_file', { path, ...invokeArgs });
    }
    this.duration = result.duration;
    this.peaks    = result.peaks?.length ? result.peaks : null;
    this._loaded  = true;

    if (!cachedMeta && result.peaks?.length) {
      LibraryManager.saveMeta({
        id: this.trackId,
        peaks: result.peaks,
        nativeDuration: result.duration,
        sampleRate: result.sample_rate,
      }).catch(() => {});
    }
    return result;
  }

  async play(offset, effectiveVolume) {
    if (!this._loaded) return;
    const offsetSecs = offset !== undefined ? offset : this.pauseOffset;
    const vol = effectiveVolume !== undefined ? effectiveVolume * VOLUME_MULTIPLIER : this._vol;
    setLoading(this.trackId, true);
    try {
    await applyGain(this.trackId); // loudness normalization for this song
    await invoke('audio_play', {
      offsetSecs,
      semitones:   this.semitones,
      cents:       this.cents,
      speed:       this.speed,
      volume:      vol,
      loopEnabled: this.loopEnabled,
      loopStart:   this.loopStart * this.duration,
      loopEnd:     this.loopEnd   * this.duration,
    });
    } finally { setLoading(this.trackId, false); }
    this.isPlaying = true;
  }

  async pause() {
    if (!this.isPlaying) return;
    this.isPlaying = false; // synchronous — prevents double-pause from rapid clicks
    const pos = await invoke('audio_pause');
    this.pauseOffset = pos;
    this._paused = true;
    this._seekedWhilePaused = false;
  }

  async resume() {
    if (this.isPlaying || !this._loaded) return;
    await invoke('audio_resume');
    this.isPlaying = true;
    this._paused = false;
  }

  /** The engine switched to this song gaplessly (Perform segue): it is already
   * loaded and playing from 0 — mirror that without any IPC. */
  adoptSegue(duration) {
    this.duration = duration;
    this._loaded = true;
    this._paused = false;
    this.pauseOffset = 0;
    this.isPlaying = true;
  }

  async stop(resetOffset = true) {
    this._paused = false;
    await invoke('audio_stop');
    if (resetOffset) this.pauseOffset = 0;
    this.isPlaying = false;
  }

  async seek(fraction) {
    const t = fraction * this.duration;
    this.pauseOffset = t;
    if (!this.isPlaying) this._seekedWhilePaused = true;
    if (this.isPlaying) {
      await invoke('audio_seek', {
        offsetSecs:  t,
        semitones:   this.semitones,
        cents:       this.cents,
        speed:       this.speed,
        volume:      this._vol,
        loopEnabled: this.loopEnabled,
        loopStart:   this.loopStart * this.duration,
        loopEnd:     this.loopEnd   * this.duration,
      });
    } else if (this.onProgress) {
      this.onProgress(fraction, t);
    }
  }

  get currentTime() {
    return this.pauseOffset;
  }

  get _vol() { return this.volume * this._masterVolume * VOLUME_MULTIPLIER; }

  setVolume(v) {
    this.volume = v;
    invoke('audio_set_volume', { volume: this._vol }).catch(() => {});
  }

  _schedulePitchInvoke() {
    clearTimeout(this._semitoneDebounce);
    this._semitoneDebounce = setTimeout(() => {
      invoke('audio_set_semitones', {
        semitones:   this.semitones,
        cents:       this.cents,
        speed:       this.speed,
        volume:      this._vol,
        loopEnabled: this.loopEnabled,
        loopStart:   this.loopStart * this.duration,
        loopEnd:     this.loopEnd   * this.duration,
      }).catch(() => {});
    }, 150);
  }

  setSemitones(s) {
    this.semitones = s;
    if (!this.isPlaying) return;
    this._schedulePitchInvoke();
  }

  setCents(c) {
    this.cents = c;
    if (!this.isPlaying) return;
    this._schedulePitchInvoke();
  }

  setSpeed(s) {
    this.speed = s;
    if (!this.isPlaying) {
      if (this._paused) this._seekedWhilePaused = true;
      return;
    }
    clearTimeout(this._speedDebounce);
    this._speedDebounce = setTimeout(() => {
      invoke('audio_set_speed', {
        speed:       this.speed,
        semitones:   this.semitones,
        cents:       this.cents,
        volume:      this._vol,
        loopEnabled: this.loopEnabled,
        loopStart:   this.loopStart * this.duration,
        loopEnd:     this.loopEnd   * this.duration,
      }).catch(() => {});
    }, 150);
  }

  setLoopEnabled(enabled) {
    this.loopEnabled = enabled;
    invoke('audio_set_loop', {
      enabled,
      loopStart: this.loopStart * this.duration,
      loopEnd:   this.loopEnd   * this.duration,
    }).catch(() => {});
  }

  setLoopPoints(start, end) {
    this.loopStart = start;
    this.loopEnd   = end;
    invoke('audio_set_loop', {
      enabled:   this.loopEnabled,
      loopStart: start * this.duration,
      loopEnd:   end   * this.duration,
    }).catch(() => {});
  }
}

// Players map: trackId -> TrackPlayer
export const players = {};
