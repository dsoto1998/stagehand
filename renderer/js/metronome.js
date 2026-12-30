// ─── METRONOME ────────────────────────────────────────────────
import { resume, getCtx, getMaster, getMetronomeGain } from './audio-engine.js';

let bpm = 120;
let subdivision = 1;
let beatsPerBar = 4;
let beatUnit = 4;                              // denominator: 4 or 8
let beatAccents = [true, false, false, false]; // per-beat accent; length = beatsPerBar
let isRunning = false;
let nextNoteTime = 0;
let currentBeat = 0;
let totalBeats = 0;
let startTime = 0;
let schedulerTimer = null;
let volume = 0.8;
let accentEnabled = true;
const customBuffers = { accent: null, quarter: null, eighth: null, subdivision: null };
const LOOKAHEAD = 0.1;
const SCHEDULE_INTERVAL = 25;
const VOLUME_MULTIPLIER = 5;

// Beat flash callbacks: [{time, beat, totalBeats}]
let flashQueue = [];
let flashRaf = null;

// External beat callback (fires on every main beat / quarter-note position)
let beatCallback = null;
function onBeat(fn) { beatCallback = fn; }

const SYNTH_PARAMS = {
  accent:      { freq: 1800, decay: 0.06, stop: 0.08, vol: 1.0 },
  quarter:     { freq: 1200, decay: 0.04, stop: 0.06, vol: 0.85 },
  eighth:      { freq: 900,  decay: 0.025, stop: 0.04, vol: 0.7 },
  subdivision: { freq: 700,  decay: 0.025, stop: 0.04, vol: 0.6 },
};

function scheduleNote(time, beatType) {
  const c = resume();
  const buf = customBuffers[beatType];
  const p = SYNTH_PARAMS[beatType];

  if (buf) {
    const source = c.createBufferSource();
    source.buffer = buf;
    const gainNode = c.createGain();
    gainNode.gain.value = volume * p.vol * VOLUME_MULTIPLIER;
    source.connect(gainNode);
    gainNode.connect(getMetronomeGain());
    source.start(time);
  } else {
    // Synthesize click
    const oscillator = c.createOscillator();
    const env = c.createGain();
    oscillator.connect(env);
    const gainNode = c.createGain();
    gainNode.gain.value = volume * VOLUME_MULTIPLIER;
    env.connect(gainNode);
    gainNode.connect(getMetronomeGain());
    oscillator.frequency.value = p.freq;
    oscillator.type = 'sine';
    env.gain.setValueAtTime(0, time);
    env.gain.linearRampToValueAtTime(p.vol * 0.9, time + 0.002);
    env.gain.exponentialRampToValueAtTime(0.001, time + p.decay);
    oscillator.start(time);
    oscillator.stop(time + p.stop);
  }
}

function scheduler() {
  const c = getCtx();
  const subdivSteps = subdivision;
  const secPerBeat = (beatUnit === 8) ? 30 / bpm : 60 / bpm;
  const secPerSubdiv = secPerBeat / subdivSteps;
  const barLength = beatsPerBar * subdivSteps;

  while (nextNoteTime < c.currentTime + LOOKAHEAD) {
    const pos = totalBeats % barLength;
    const beatIdx = Math.floor(pos / subdivSteps);
    const isBeatBoundary = pos % subdivSteps === 0;
    let beatType;
    if (isBeatBoundary && accentEnabled && beatAccents[beatIdx]) beatType = 'accent';
    else if (isBeatBoundary)                                     beatType = 'quarter';
    else if (subdivSteps === 4 && pos % 2 === 0)                 beatType = 'eighth';
    else                                                         beatType = 'subdivision';
    scheduleNote(nextNoteTime, beatType);

    flashQueue.push({ time: nextNoteTime, beat: pos, subdivSteps });

    nextNoteTime += secPerSubdiv;
    totalBeats++;
  }
}

function flashLoop() {
  if (!isRunning) { flashRaf = null; return; }
  const c = getCtx();
  const now = c.currentTime;
  while (flashQueue.length && flashQueue[0].time <= now + 0.02) {
    const item = flashQueue.shift();
    if (item.beat % item.subdivSteps === 0 && beatCallback) {
      const beatIdx = Math.floor(item.beat / item.subdivSteps);
      beatCallback(beatIdx);
    }
  }
  flashRaf = requestAnimationFrame(flashLoop);
}

function start() {
  const c = resume();
  isRunning = true;
  totalBeats = 0;
  startTime = c.currentTime;
  nextNoteTime = c.currentTime;
  flashQueue = [];
  scheduler();
  schedulerTimer = setInterval(scheduler, SCHEDULE_INTERVAL);
  if (!flashRaf) flashLoop();
}

function stop() {
  isRunning = false;
  clearInterval(schedulerTimer);
  flashQueue = [];
  cancelAnimationFrame(flashRaf);
  flashRaf = null;
}

function setBpm(v) {
  bpm = Math.max(20, Math.min(300, v));
}

function getBpm() { return bpm; }
function getSubdivision() { return subdivision; }
function setVolume(v) { volume = v; }
function setSubdivision(s) {
  const changed = s !== subdivision;
  subdivision = s;
  if (isRunning && changed) {
    const c = getCtx();
    const secPerBeat = (beatUnit === 8) ? 30 / bpm : 60 / bpm;
    const secPerSubdiv = secPerBeat / s;
    // Notes already handed to Web Audio keep playing as scheduled. From the next
    // unscheduled moment on, snap to the new grid's next step (the grid is anchored
    // to startTime, so it stays in phase with the beats). Waiting for the next
    // beat, as this used to, made the change feel ignored for up to a full beat.
    const from = Math.max(c.currentTime, nextNoteTime) - startTime;
    const steps = Math.ceil(from / secPerSubdiv - 1e-6);
    nextNoteTime = startTime + steps * secPerSubdiv;
    totalBeats = steps % (beatsPerBar * s);
    flashQueue = flashQueue.filter(f => f.time < nextNoteTime); // keep flashes for notes already scheduled
  }
}
function setTimeSignature(numerator, denominator) {
  beatsPerBar = numerator;
  beatUnit = denominator;
  beatAccents = Array.from({ length: numerator }, (_, i) => i === 0);
}
function setBeatAccent(beatIdx, v) { beatAccents[beatIdx] = v; }
function getTimeSignature() { return { numerator: beatsPerBar, denominator: beatUnit }; }
function getBeatAccents() { return [...beatAccents]; }
function setCustomBuffer(type, buf) { customBuffers[type] = buf; }
function getCustomBuffer(type) { return customBuffers[type]; }
function setAccent(enabled) { accentEnabled = enabled; }
function getAccent() { return accentEnabled; }
function isActive() { return isRunning; }

// ─── CLICK SCHEDULE (Perform mode) ───────────────────────────
// Array-driven scheduler, independent of the modulo scheduler above. Plays a
// precomputed list of clicks whose times are given on the *song audio* timeline
// (seconds from the start of the recording, matching BeatNet's beat times), then
// mapped onto the Web Audio clock via a movable anchor that Perform re-syncs on
// every playback_progress event.

let clickSchedule = [];
let clickScheduled = [];  // parallel bool array — true once a click has actually
                           // been handed to scheduleNote() (an irrevocable
                           // oscillator.start() call). Never re-fire an index
                           // once true, even if reanchoring shifts its mapped time.
let clickIdx = 0;         // monotonic scan cursor — reanchor must NOT rewind this,
                           // or an already-scheduled click gets scheduled again
                           // under the new anchor = an audible doubled/phased click.
let clickAnchorCtx = 0;    // ctx.currentTime that corresponds to clickAnchorSong
let clickAnchorSong = 0;   // song-timeline seconds
let clickOffset = 0;       // user trim, seconds (+ = click later)
let clickTimer = null;
let clickMuted = false;   // Perform-only mute: silences the click schedule, not the plain metronome
let clickRunning = false;
const CLICK_LOOKAHEAD = 0.12;

// Click-schedule observer (MIDI clock mirrors the Perform click timeline).
// Called as fn(kind, data): 'start' {clicks}, 'replace' {clicks}, 'remap', 'stop',
// 'end' (list ran out; already-queued clicks still sound).
let clickListener = null;
function onClickSchedule(fn) { clickListener = fn; }
function emitClick(kind, data) {
  if (!clickListener) return;
  try { clickListener(kind, data); } catch (e) { console.error('[stagehand] click listener:', e); }
}
/** Song time whose click is scheduled at ctx time `ctxT` (offset included). */
function clickSongTimeAt(ctxT) {
  return clickAnchorSong + (ctxT - clickAnchorCtx) - clickOffset;
}

// Guide voice for count-offs ("1 . 2 . 1 2 3 4"): one AudioBuffer per number,
// loaded by guide-voice.js. Independent of the click mute — a guide track and
// a click are separate things, so muting the click keeps the count.
const voiceBuffers = {};   // number -> AudioBuffer
let voiceEnabled = true;
let voiceVolume = 1.0;   // guide voice level, 0..2 - independent of the click volume slider
const VOICE_BASE_GAIN = 6; // recordings peak near -6 dBFS; 6 = the old default (click volume 80% x5 x1.5)

function scheduleVoice(time, num) {
  const buf = voiceBuffers[num];
  if (!buf) return;
  const c = resume();
  const source = c.createBufferSource();
  source.buffer = buf;
  const gainNode = c.createGain();
  // Own level (the Guide slider), deliberately NOT tied to the click volume.
  gainNode.gain.value = VOICE_BASE_GAIN * voiceVolume;
  source.connect(gainNode);
  gainNode.connect(getMetronomeGain());
  source.start(time);
}

function setVoiceBuffers(bufs) {
  for (const k of Object.keys(voiceBuffers)) delete voiceBuffers[k];
  Object.assign(voiceBuffers, bufs || {});
}
function hasVoice() { return Object.keys(voiceBuffers).length > 0; }
function setVoiceEnabled(v) { voiceEnabled = !!v; }
function getVoiceEnabled() { return voiceEnabled; }
function setVoiceVolume(v) { voiceVolume = Math.max(0, v); }
function getVoiceVolume() { return voiceVolume; }

function clickCtxTime(ck) {
  return clickAnchorCtx + (ck.songT - clickAnchorSong) + clickOffset;
}

function clickScheduler() {
  if (!clickRunning) return;
  const c = getCtx();
  const horizon = c.currentTime + CLICK_LOOKAHEAD;
  while (clickIdx < clickSchedule.length) {
    if (clickScheduled[clickIdx]) { clickIdx++; continue; }
    const ck = clickSchedule[clickIdx];
    const t = clickCtxTime(ck);
    if (t >= horizon) break;
    // Honour the Accent toggle here too, not just in the plain metronome path
    // above — with accents off every click is the same sound, which is what you
    // want when playing to a click rather than counting bars.
    if (t >= c.currentTime && !clickMuted) {
      scheduleNote(t, (accentEnabled && ck.accent) ? 'accent' : (ck.type || 'quarter'));
    }
    if (t >= c.currentTime && voiceEnabled && ck.voice) scheduleVoice(t, ck.voice);
    clickScheduled[clickIdx] = true;
    clickIdx++;
  }
  if (clickIdx >= clickSchedule.length) stopClickSchedule(true);
}

/**
 * @param clicks  [{songT, accent}] sorted ascending by songT
 * @param anchorCtxTime   ctx.currentTime value that maps to anchorSongTime
 * @param anchorSongTime  song-timeline seconds at anchorCtxTime
 * @param offsetSec       initial user trim
 */
function startClickSchedule(clicks, { anchorCtxTime, anchorSongTime, offsetSec = 0 } = {}) {
  resume();
  clickSchedule = clicks.slice().sort((a, b) => a.songT - b.songT);
  clickScheduled = new Array(clickSchedule.length).fill(false);
  clickIdx = 0;
  clickOffset = offsetSec;
  clickRunning = true;
  clickAnchorCtx = anchorCtxTime;
  clickAnchorSong = anchorSongTime;
  clearInterval(clickTimer);
  clickScheduler();
  clickTimer = setInterval(clickScheduler, SCHEDULE_INTERVAL);
  emitClick('start', { clicks: clickSchedule });
}

/**
 * Move the ctx<->song mapping so anchorSongTime now lands at anchorCtxTime.
 * Only ever affects clicks the scheduler hasn't committed to the Web Audio
 * timeline yet (clickScheduled[i] === false) — a click that already got a real
 * oscillator.start() call is never rescheduled, so this is safe to call as
 * often as playback_progress fires without ever producing a doubled click.
 */
function reanchorClickSchedule(anchorCtxTime, anchorSongTime) {
  if (!clickRunning) return;
  clickAnchorCtx = anchorCtxTime;
  clickAnchorSong = anchorSongTime;
  emitClick('remap');
  // Note: clickIdx is NOT rewound — it only ever advances (in clickScheduler),
  // so already-scheduled clicks can never be revisited.
}

function setClickMuted(m) { clickMuted = !!m; }
function getClickMuted() { return clickMuted; }
/**
 * Swap the click list for a new one on the SAME ctx<->song mapping, without
 * restarting playback or the mapping: clicks due within the lookahead window were
 * already handed to Web Audio, so they are marked done; everything after plays from
 * the new list. Used when the Subdivision setting changes mid-song, so the change
 * lands within ~150 ms with no doubled or dropped click.
 */
function replaceClickSchedule(clicks) {
  if (!clickRunning) return;
  const cutoff = getCtx().currentTime + CLICK_LOOKAHEAD + 0.03;
  clickSchedule = clicks.slice().sort((a, b) => a.songT - b.songT);
  clickScheduled = clickSchedule.map(ck => clickCtxTime(ck) < cutoff);
  clickIdx = 0;
  emitClick('replace', { clicks: clickSchedule });
}

function setClickOffset(sec) { clickOffset = sec; if (clickRunning) emitClick('remap'); }

/** @param ranOut  true when the list simply ran out (its last clicks are still
 *  queued in Web Audio) rather than playback being stopped. */
function stopClickSchedule(ranOut = false) {
  if (clickRunning) emitClick(ranOut === true ? 'end' : 'stop');
  clickRunning = false;
  clearInterval(clickTimer);
  clickTimer = null;
  clickSchedule = [];
  clickScheduled = [];
  clickIdx = 0;
}

function isClickScheduleActive() { return clickRunning; }

export const Metronome = { start, stop, setBpm, getBpm, getSubdivision, setVolume, setSubdivision, setTimeSignature, setBeatAccent, getTimeSignature, getBeatAccents, setCustomBuffer, getCustomBuffer, setAccent, getAccent, isActive, onBeat, startClickSchedule, reanchorClickSchedule, replaceClickSchedule, setClickMuted, getClickMuted, setClickOffset, stopClickSchedule, isClickScheduleActive, onClickSchedule, clickSongTimeAt, setVoiceBuffers, hasVoice, setVoiceEnabled, getVoiceEnabled, setVoiceVolume, getVoiceVolume };


// ─── TAP TEMPO ───────────────────────────────────────────────
let taps = [];
const MAX_GAP = 3000;

function tap() {
  const now = Date.now();
  if (taps.length > 0 && now - taps[taps.length-1] > MAX_GAP) taps = [];
  taps.push(now);
  if (taps.length < 2) return null;
  if (taps.length > 8) taps = taps.slice(-8);
  const intervals = [];
  for (let i = 1; i < taps.length; i++) intervals.push(taps[i] - taps[i-1]);
  const avg = intervals.reduce((a,b) => a+b, 0) / intervals.length;
  return Math.round(60000 / avg);
}

function count() { return taps.length; }
function reset() { taps = []; }

export const TapTempo = { tap, count, reset };
