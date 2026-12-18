// ─── MIDI CLOCK ───────────────────────────────────────────────
// Mirrors the Perform click timeline to a MIDI output as beat clock (24 ticks
// per beat), so gear like a Helix locks its tempo to each song's tempo map.
// Timing itself happens in Rust (src-tauri/src/midi_out.rs); this module only
// hands over tick times on the song timeline and keeps the mapping in sync.
import { invoke } from './tauri-api.js';
import { getCtx } from './audio-engine.js';
import { Metronome } from './metronome.js';
import { buildClockTicks } from './click-utils.js';

const LS_KEY = 'stagehand_midi_out';
const DEFAULTS = { device: '', clock: true, transport: true, offsetMs: 0 };
// A stop that is followed this quickly by a new start (seek, segue hand-off)
// is a continuation: the device never sees Stop / Start, just steady clock.
const STOP_GRACE_MS = 300;

let cfg = load();
let portOpen = false;
let running = false;      // Rust is clocking a schedule
let stopTimer = null;
let lastRemap = 0;
const REMAP_MIN_MS = 200;

function load() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(LS_KEY) || '{}') }; }
  catch { return { ...DEFAULTS }; }
}
function save() { localStorage.setItem(LS_KEY, JSON.stringify(cfg)); }

export function getMidiConfig() { return { ...cfg }; }
const active = () => portOpen && cfg.clock;

/** Song time that should be clocked right now: the click due now, minus the
 *  audio output latency (clicks are heard that much after they're scheduled),
 *  minus the user's MIDI offset (+ = clock later). */
function songNow() {
  const ctx = getCtx();
  const lat = (ctx.outputLatency || ctx.baseLatency || 0);
  return Metronome.clickSongTimeAt(ctx.currentTime - lat) - cfg.offsetMs / 1000;
}

function cancelPendingStop() {
  if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; return true; }
  return false;
}

function onClick(kind, data) {
  if (!active()) return;
  switch (kind) {
    case 'start': {
      const continuing = cancelPendingStop() && running;
      running = true;
      invoke('midi_clock_start', {
        ticks: buildClockTicks(data.clicks),
        songNow: songNow(),
        transport: cfg.transport,
        sendStart: !continuing,
      }).catch(e => console.warn('[stagehand] midi clock start:', e));
      break;
    }
    case 'replace':
      if (running) invoke('midi_clock_replace', { ticks: buildClockTicks(data.clicks) }).catch(() => {});
      break;
    case 'remap': {
      // Progress events re-anchor the click ~50x a second; the clock only
      // needs a fresh fix a few times a second (Rust averages them anyway).
      const t = performance.now();
      if (running && t - lastRemap >= REMAP_MIN_MS) {
        lastRemap = t;
        invoke('midi_clock_reanchor', { songNow: songNow() }).catch(() => {});
      }
      break;
    }
    case 'stop':
      cancelPendingStop();
      stopTimer = setTimeout(() => {
        stopTimer = null;
        running = false;
        invoke('midi_clock_stop', { sendStop: cfg.transport }).catch(() => {});
      }, STOP_GRACE_MS);
      break;
    case 'end':
      // The last clicks are still queued: let Rust play out its remaining
      // ticks (it sends Stop itself after the last one).
      running = false;
      break;
  }
}

async function openPort() {
  portOpen = false;
  if (!cfg.device) { await invoke('midi_out_open', { name: '' }).catch(() => {}); return null; }
  try {
    await invoke('midi_out_open', { name: cfg.device });
    portOpen = true;
    return null;
  } catch (e) {
    return String(e?.message || e);
  }
}

function stopNow() {
  cancelPendingStop();
  if (running) invoke('midi_clock_stop', { sendStop: cfg.transport }).catch(() => {});
  running = false;
}

// ─── Settings → Audio → MIDI Out ─────────────────────────────

export function initMidiClock() {
  Metronome.onClickSchedule(onClick);

  const sel = document.getElementById('sp-midi-device');
  const refresh = document.getElementById('sp-midi-refresh');
  const clockT = document.getElementById('sp-midi-clock');
  const transT = document.getElementById('sp-midi-transport');
  const off = document.getElementById('sp-midi-offset');
  const offVal = document.getElementById('sp-midi-offset-val');
  const status = document.getElementById('sp-midi-status');

  const setStatus = (msg, isErr = false) => {
    if (!status) return;
    status.textContent = msg || '';
    status.classList.toggle('sp-status-err', !!isErr);
  };

  async function fillDevices() {
    let names = [];
    try { names = (await invoke('midi_out_list')) || []; } catch (e) { setStatus('Could not list MIDI devices', true); }
    if (!sel) return names;
    sel.innerHTML = '';
    sel.add(new Option('None', ''));
    for (const n of names) sel.add(new Option(n, n));
    if (cfg.device && !names.includes(cfg.device)) {
      sel.add(new Option(`${cfg.device} (not connected)`, cfg.device));
    }
    sel.value = cfg.device;
    return names;
  }

  async function applyDevice() {
    stopNow();
    const err = await openPort();
    if (err) setStatus(err, true);
    else setStatus('');
  }

  const paintOffset = () => {
    if (!off) return;
    off.value = String(cfg.offsetMs);
    off.style.setProperty('--range-val', ((cfg.offsetMs + 100) / 2) + '%');
    if (offVal) offVal.textContent = `${cfg.offsetMs > 0 ? '+' : ''}${cfg.offsetMs} ms`;
  };

  if (clockT) clockT.checked = !!cfg.clock;
  if (transT) transT.checked = !!cfg.transport;
  paintOffset();

  sel?.addEventListener('change', () => { cfg.device = sel.value; save(); applyDevice(); });
  refresh?.addEventListener('click', async () => {
    refresh.classList.add('spinning');
    await fillDevices();
    refresh.classList.remove('spinning');
    if (cfg.device && !portOpen) applyDevice();
  });
  clockT?.addEventListener('change', () => {
    cfg.clock = clockT.checked; save();
    if (!cfg.clock) stopNow();
  });
  transT?.addEventListener('change', () => { cfg.transport = transT.checked; save(); });
  off?.addEventListener('input', () => {
    cfg.offsetMs = Math.round(parseInt(off.value, 10) || 0);
    save(); paintOffset();
    if (running) invoke('midi_clock_reanchor', { songNow: songNow() }).catch(() => {});
  });
  off?.addEventListener('dblclick', () => {
    cfg.offsetMs = 0; save(); paintOffset();
    if (running) invoke('midi_clock_reanchor', { songNow: songNow() }).catch(() => {});
  });

  // Open the saved device at startup; a missing device just shows in the picker.
  fillDevices().then(() => { if (cfg.device) applyDevice(); });
}
