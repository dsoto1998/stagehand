// ─── PROCESSING QUEUE + PERFORM PANELS ───────────────────────
//
// Owns two sidebar panels:
//   #panel-queue    — click-track analysis jobs (live progress from Rust events)
//   #panel-perform  — songs that have a click track; plays them with a 2-bar
//                     count-off, click locked to the recording.
//
// Perform has no transport of its own: picking a song "arms" it in the bottom
// player, whose play/pause/scrub then drive the count-off + click session.
// The click is the Web Audio metronome, re-anchored to the reported song
// position on every playback_progress event.

import * as LibraryManager from './library-manager.js';
import { TrackPlayer, players } from './track-player.js';
import { Metronome } from './metronome.js';
import { getCtx, resume } from './audio-engine.js';
import { listen, invoke } from './tauri-api.js';
import { formatTime } from './ui-utils.js';
import { buildClickSchedule, applySubdivision } from './click-utils.js';
import { ICONS } from './icons.js';
import { getCachedArtwork } from './artwork-manager.js';

const OFFSET_KEY = 'stagehand_perform_offset'; // milliseconds

// The click-offset slider and "Click starts at" override are hidden in the UI.
// While hidden, any previously saved values are ignored (not deleted) so the
// click always follows the tempo map exactly. Flip to true when the controls
// come back.
const TRIM_CONTROLS_ENABLED = false;

let deps = {
  getTracks: () => [],
  getMasterVolume: () => 1,
  notify: () => {},
  onBeforePerform: () => {},
  onArm: () => {},
  onPerformStopped: () => {},
  onClickTrackReady: () => {},
};

// jobs: trackId -> { state, message }
const jobs = new Map();

let selectedPerformId = null;
let performing = false;
let starting = false; // true from the first click until performing flips true (or it aborts) — blocks a second click from double-scheduling
let performPlayer = null;
let performTrackId = null;
let startWatchRaf = null;
let offsetMs = TRIM_CONTROLS_ENABLED ? (parseInt(localStorage.getItem(OFFSET_KEY) || '0', 10) || 0) : 0;
let currentAutoAnchor = null; // sidecar's anchorT for the currently-selected song, for the input's placeholder
let startAtSec = 0;    // where the NEXT play should start from (0 = full count-off; >0 = jump straight in)
let performClicks = null;  // full click list (subdivisions included) for the active Perform session — reused to rebuild the schedule on a mid-session seek
let performBaseClicks = null; // beat-level clicks before subdivision, so a live Subdivision change can re-expand

// ─── init ────────────────────────────────────────────────────

export function initPerformPanel(options = {}) {
  deps = { ...deps, ...options };

  wireOffsetSlider();
  wireAnchorControl();

  listen('clicktrack_progress', e => onJobEvent(e.payload)).catch(() => {});
  listen('clicktrack_done', e => onJobDone(e.payload)).catch(() => {});
  listen('clicktrack_error', e => onJobEvent({ ...e.payload, stage: 'error' })).catch(() => {});
  listen('playback_progress', e => {
    if (!performing) return;
    Metronome.reanchorClickSchedule(getCtx().currentTime, e.payload.position);
  }).catch(() => {});
  listen('playback_ended', () => { if (performing) stopPerform(); }).catch(() => {});

  // Rebuild the queue after an app restart.
  invoke('clicktrack_status').then(list => {
    for (const j of list || []) jobs.set(j.track_id, { state: j.state, message: j.message });
    renderQueue();
  }).catch(() => {});

  renderQueue();
  renderPerformList();
}

/** Called by ui-controller when a "Create Click Track" action is dispatched. */
export function markQueued(trackIds) {
  for (const id of trackIds) jobs.set(id, { state: 'queued' });
  renderQueue();
  updateBadge();
}

/** Called by ui-controller after the library `tracks` array changes. */
export function refreshPerformData() {
  renderPerformList();
  renderQueue();
}

// ─── job events ──────────────────────────────────────────────

function onJobEvent(payload) {
  if (!payload || !payload.track_id) return;
  jobs.set(payload.track_id, { state: payload.stage, message: payload.message || null });
  renderQueue();
  updateBadge();
  if (payload.stage === 'error' && payload.message && payload.message !== 'cancelled') {
    const t = deps.getTracks().find(x => x.id === payload.track_id);
    deps.notify(`Click track failed for "${t?.name || payload.track_id}": ${payload.message}`, 'error');
  }
}

async function onJobDone(payload) {
  const { track_id, numerator, tempo_bpm } = payload;
  jobs.set(track_id, { state: 'done' });
  updateBadge();

  const track = deps.getTracks().find(t => t.id === track_id);
  const clickTrack = {
    status: 'ready',
    numerator: numerator || 4,
    tempoBpm: tempo_bpm || null,
    generatedAt: Date.now(),
  };
  const meta = { id: track_id, clickTrack };
  if (track && !track.timeSig && numerator) meta.timeSig = `${numerator}/4`;

  if (track) {
    track.clickTrack = clickTrack;
    if (meta.timeSig) track.timeSig = meta.timeSig;
  }
  try { await LibraryManager.saveMeta(meta); } catch (e) { console.warn('saveMeta clickTrack failed', e); }

  deps.notify(`Click track ready: "${track?.name || track_id}"`, 'success');
  deps.onClickTrackReady(track_id);
  renderQueue();
  renderPerformList();
}

// ─── Processing Queue panel ──────────────────────────────────

const STAGE_LABEL = {
  queued: 'Queued', decoding: 'Decoding…', analyzing: 'Analyzing…', done: 'Done', error: 'Failed',
};

function renderQueue() {
  const list = document.getElementById('queue-list');
  if (!list) return;
  const tracksById = new Map(deps.getTracks().map(t => [t.id, t]));
  const entries = [...jobs.entries()];

  if (!entries.length) {
    list.innerHTML = '<div class="perform-empty">No click tracks have been requested yet.<br>Right-click a song in the Library and choose <b>Create Click Track</b>.</div>';
    return;
  }

  list.innerHTML = entries.map(([id, j]) => {
    const t = tracksById.get(id);
    const name = t?.name || id;
    const active = j.state === 'decoding' || j.state === 'analyzing';
    const pct = j.state === 'done' ? 100 : j.state === 'analyzing' ? 66 : j.state === 'decoding' ? 25 : j.state === 'queued' ? 8 : 0;
    const label = j.state === 'error' ? (j.message || 'Failed') : STAGE_LABEL[j.state] || j.state;
    return `
      <div class="queue-row ${j.state}">
        <div class="queue-row-name" title="${escAttr(name)}">${escHtml(name)}</div>
        <div class="queue-row-bar"><div class="queue-row-fill ${active ? 'anim' : ''}" style="width:${pct}%"></div></div>
        <div class="queue-row-state">${escHtml(label)}</div>
        ${j.state === 'queued' || j.state === 'error'
          ? `<button class="queue-row-x" data-cancel="${escAttr(id)}" title="Remove">&times;</button>`
          : '<span class="queue-row-x-spacer"></span>'}
      </div>`;
  }).join('');

  list.querySelectorAll('[data-cancel]').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.cancel;
      invoke('clicktrack_cancel', { trackId: id }).catch(() => {});
      jobs.delete(id);
      renderQueue();
      updateBadge();
    });
  });
}

function updateBadge() {
  const badge = document.getElementById('queue-badge');
  if (!badge) return;
  const active = [...jobs.values()].filter(j => j.state === 'queued' || j.state === 'decoding' || j.state === 'analyzing').length;
  badge.textContent = String(active);
  badge.classList.toggle('hidden', active === 0);
}

// ─── Perform panel ───────────────────────────────────────────

function performTracks() {
  return deps.getTracks().filter(t => t.clickTrack?.status === 'ready' && t.filePath);
}

function renderPerformList() {
  const list = document.getElementById('perform-list');
  if (!list) return;
  const rows = performTracks();

  const countLabel = document.getElementById('perform-count-label');
  if (countLabel) countLabel.textContent = rows.length ? `${rows.length} song${rows.length > 1 ? 's' : ''}` : '';

  if (!rows.length) {
    list.innerHTML = '<div class="perform-empty">No songs have a click track yet.</div>';
    return;
  }

  list.innerHTML = rows.map(t => {
    const loaded = t.id === selectedPerformId;
    const playingNow = performing && t.id === performTrackId;
    const art = getCachedArtwork(t);
    const bpm = t.clickTrack.tempoBpm ? String(Math.round(t.clickTrack.tempoBpm)) : (t.bpm ? String(t.bpm) : '');
    return `
      <div class="track-row perform-row${loaded ? ' playing' : ''}" data-id="${escAttr(t.id)}">
        <div class="row-art${art ? '' : ' row-art-empty'}">${art ? `<img src="${escAttr(art)}" alt="">` : ''}</div>
        <div class="row-play-area">
          <div class="row-play-indicator"></div>
          <button class="row-play-btn" data-id="${escAttr(t.id)}" aria-label="${playingNow ? 'Pause' : 'Play'}">${playingNow ? ICONS.pause : ICONS.play}</button>
        </div>
        <div class="row-name-col"><div class="row-name">${escHtml(t.name)}</div></div>
        <div class="row-artist">${escHtml(t.artist || '')}</div>
        <div class="row-bpm">${escHtml(bpm)}</div>
        <div class="row-timesig">${escHtml(t.timeSig || '')}</div>
        <div class="row-dur">${t.duration ? formatTime(t.duration) : '--:--'}</div>
      </div>`;
  }).join('');

  list.querySelectorAll('.perform-row').forEach(row => {
    row.addEventListener('click', () => activatePerformRow(row.dataset.id));
  });
}

/** Row click / play button: same behavior as a library row — play it, or
 * toggle pause when it's already the loaded song. */
let activating = false; // true while a row click is still arming/starting — ignores overlapping clicks
async function activatePerformRow(id) {
  resume(); // keep the AudioContext resume inside the user gesture
  if (activating || starting) return;
  activating = true;
  try {
    if (id === selectedPerformId) { performToggle(); return; }
    await selectPerform(id);
    if (selectedPerformId === id) await startPerform();
  } finally {
    activating = false;
  }
}

async function selectPerform(id) {
  if (performing) stopPerform();
  selectedPerformId = id;
  startAtSec = 0;
  renderPerformList();
  const t = deps.getTracks().find(x => x.id === id);
  refreshAnchorControl(t);
  if (!t) return;
  // Load the song into the shared bottom player (paused, not yet counting in).
  try {
    await deps.onArm(id);
  } catch (e) {
    console.error('[stagehand] Perform arm failed:', e);
    deps.notify('Could not load song for Perform', 'error');
  }
}

async function refreshAnchorControl(track) {
  const input = document.getElementById('perform-anchor');
  const resetBtn = document.getElementById('perform-anchor-reset');
  if (!input) return;
  currentAutoAnchor = null;
  input.placeholder = 'auto';
  input.value = '';
  if (resetBtn) resetBtn.classList.remove('active');
  if (!track) return;

  const override = track.clickTrack?.anchorOverrideSec;
  if (Number.isFinite(override)) {
    input.value = override.toFixed(2);
    if (resetBtn) resetBtn.classList.add('active');
  }

  try {
    const descriptor = await invoke('clicktrack_get', { trackId: track.id });
    if (selectedPerformId !== track.id) return; // selection moved on while awaiting
    if (Number.isFinite(descriptor?.anchorT)) {
      currentAutoAnchor = descriptor.anchorT;
      input.placeholder = `auto (${descriptor.anchorT.toFixed(2)})`;
    }
  } catch { /* descriptor unavailable — leave generic "auto" placeholder */ }
}

// ─── transport ───────────────────────────────────────────────

function wireOffsetSlider() {
  const slider = document.getElementById('perform-offset');
  const label = document.getElementById('perform-offset-val');
  if (!slider) return;
  slider.value = String(offsetMs);
  if (label) label.textContent = fmtOffset(offsetMs);
  slider.addEventListener('input', () => {
    offsetMs = parseInt(slider.value, 10) || 0;
    localStorage.setItem(OFFSET_KEY, String(offsetMs));
    if (label) label.textContent = fmtOffset(offsetMs);
    Metronome.setClickOffset(offsetMs / 1000);
  });
}

function wireAnchorControl() {
  const input = document.getElementById('perform-anchor');
  const resetBtn = document.getElementById('perform-anchor-reset');
  if (!input) return;

  const commit = async (value) => {
    const track = deps.getTracks().find(t => t.id === selectedPerformId);
    if (!track) return;
    const clickTrack = { ...(track.clickTrack || {}) };
    if (value === null) delete clickTrack.anchorOverrideSec;
    else clickTrack.anchorOverrideSec = value;
    track.clickTrack = clickTrack;
    resetBtn?.classList.toggle('active', value !== null);
    try { await LibraryManager.saveMeta({ id: track.id, clickTrack }); } catch (e) { console.warn('saveMeta anchorOverrideSec failed', e); }
  };

  input.addEventListener('change', () => {
    const v = parseFloat(input.value);
    if (Number.isFinite(v) && v >= 0) commit(v);
    else { input.value = ''; commit(null); }
  });

  resetBtn?.addEventListener('click', () => {
    input.value = '';
    commit(null);
  });
}

function fmtOffset(ms) { return `${ms > 0 ? '+' : ''}${ms} ms`; }

async function startPerform() {
  if (starting || performing) return; // guards against a second click landing
  const id = selectedPerformId;       // before `performing` flips true below —
  const track = deps.getTracks().find(t => t.id === id); // a double-invoke was
  if (!track) return;                 // scheduling two overlapping click streams.
  starting = true;

  // Resume the AudioContext synchronously, as the first thing this handler
  // does — after an `await` yields to the event loop, some engines no longer
  // treat a resume() call as user-activated and silently refuse it, which
  // looks exactly like "nothing happens" (no click, no song).
  const ctx = resume();
  // Perform owns the click bus exclusively — kill the regular metronome (it
  // writes to the same output) so the two can't ever overlap.
  Metronome.stop();

  let descriptor;
  try {
    descriptor = await invoke('clicktrack_get', { trackId: id });
  } catch (e) {
    starting = false;
    deps.notify('Could not read click track data — try regenerating it', 'error');
    return;
  }
  const sched = buildClickSchedule(descriptor, {
    countOffBars: 2,
    anchorOverrideSec: TRIM_CONTROLS_ENABLED ? track.clickTrack?.anchorOverrideSec : undefined,
  });
  // Inherit the metronome panel's Subdivision (volume + accent are read live
  // by Metronome itself, so they already apply to Perform clicks).
  performBaseClicks = sched.clicks;
  sched.clicks = applySubdivision(sched.clicks, Metronome.getSubdivision());
  if (!sched.clicks.length) {
    starting = false;
    deps.notify('Click track has no beats', 'error');
    return;
  }

  // Scrubbed to a test point: skip the count-off entirely, jump straight in.
  // Only clicks at/after the scrub point are scheduled; audio starts immediately
  // instead of waiting for the count-off's usual lead-in.
  const startFrom = startAtSec > 0.05 ? startAtSec : 0;
  const scheduledClicks = startFrom > 0 ? sched.clicks.filter(c => c.songT >= startFrom) : sched.clicks;
  const anchorSongTime = startFrom > 0 ? startFrom : sched.firstClickSongTime;
  if (!scheduledClicks.length) {
    starting = false;
    deps.notify('Seek position is past the last click — move it earlier', 'error');
    return;
  }
  performClicks = sched.clicks; // kept for restartClickScheduleFrom() on a later mid-session seek

  deps.onBeforePerform(id);

  performPlayer = players[id] || (players[id] = new TrackPlayer(id));
  performPlayer.semitones = track.semitones || 0;
  performPlayer.cents = track.cents ?? 0;
  performPlayer.speed = 1.0;
  performPlayer.volume = track.volume !== undefined ? track.volume : 1.0;
  performPlayer._masterVolume = deps.getMasterVolume();
  performPlayer.loopEnabled = false;

  try {
    const cm = track.peaks
      ? { peaks: track.peaks, nativeDuration: track.nativeDuration, sampleRate: track.sampleRate }
      : null;
    await performPlayer.loadFile(track.filePath, cm);
  } catch (e) {
    starting = false;
    deps.notify('Could not decode audio for Perform', 'error');
    deps.onPerformStopped(); // onBeforePerform already flipped the player to "playing"
    return;
  }

  try {
    performing = true;
    starting = false;
    performTrackId = id;
    renderPerformList();

    const anchorCtx = ctx.currentTime + 0.2;
    Metronome.startClickSchedule(scheduledClicks, {
      anchorCtxTime: anchorCtx,
      anchorSongTime,
      offsetSec: offsetMs / 1000,
    });

    // ctx time at which song audio should begin playing — immediately when
    // starting from a scrub point, otherwise after the usual count-off lead-in.
    const audioStartCtx = startFrom > 0 ? anchorCtx : anchorCtx - sched.firstClickSongTime;
    const effVol = performPlayer.volume * deps.getMasterVolume();

    const watch = () => {
      if (!performing) return;
      if (ctx.currentTime >= audioStartCtx) {
        performPlayer.play(startFrom, effVol)
          .catch(e => {
            console.error('[stagehand] Perform song playback failed:', e);
            deps.notify('Could not start song playback: ' + (e?.message || e), 'error');
          });
        startWatchRaf = null;
        return;
      }
      startWatchRaf = requestAnimationFrame(watch);
    };
    watch();
  } catch (e) {
    console.error('[stagehand] Perform start failed:', e);
    deps.notify('Could not start Perform playback: ' + (e?.message || e), 'error');
    performing = false;
    starting = false;
    deps.onPerformStopped();
  }
}

/** Rebuild and restart the click schedule from a new song position — used
 * whenever the user manually seeks mid-session (forward or backward), since
 * Metronome's scan cursor only ever advances and can't be pointed backward
 * by reanchoring alone. */
function restartClickScheduleFrom(sec) {
  if (!performing || !performClicks) return;
  const filtered = performClicks.filter(c => c.songT >= sec);
  if (!filtered.length) {
    Metronome.stopClickSchedule();
    return;
  }
  Metronome.stopClickSchedule();
  Metronome.startClickSchedule(filtered, {
    anchorCtxTime: getCtx().currentTime + 0.05,
    anchorSongTime: sec,
    offsetSec: offsetMs / 1000,
  });
}

function stopPerform({ keepPosition = false } = {}) {
  const wasPerforming = performing;
  performing = false;
  starting = false;
  if (startWatchRaf) { cancelAnimationFrame(startWatchRaf); startWatchRaf = null; }
  Metronome.stopClickSchedule();
  if (performPlayer) { performPlayer.stop(true).catch(() => {}); }
  performPlayer = null;
  performTrackId = null;
  performClicks = null;
  performBaseClicks = null;
  if (!keepPosition) startAtSec = 0;
  renderPerformList();
  if (wasPerforming) deps.onPerformStopped();
}

export function isPerforming() { return performing; }

/** True when `id` is the song currently armed in the Perform panel. */
export function isPerformTrack(id) { return !!id && id === selectedPerformId; }

/** Bottom-player play/pause for the armed song: count in / jump in, or pause. */
export function performToggle() {
  if (performing) {
    startAtSec = performPlayer ? performPlayer.currentTime : startAtSec;
    stopPerform({ keepPosition: true });
  } else {
    startPerform();
  }
}

/** Bottom-player seek (seconds) while a Perform song is loaded. */
export function performSeek(sec) {
  // During the count-off the song hasn't started and audio/click are locked
  // to the start time already captured — a seek then is ignored.
  if (performing && !performPlayer?.isPlaying) return;
  startAtSec = sec;
  // The player itself was already seeked by the caller; only the click
  // schedule needs rebuilding (see restartClickScheduleFrom).
  if (performing) restartClickScheduleFrom(sec);
}

/** The metronome panel's Subdivision changed — re-voice the running click. */
export function performResubdivide() {
  // Before the song audio starts (count-off) the schedule is anchored to the
  // count-off timing; leave it alone and let the next start pick this up.
  if (!performing || !performBaseClicks || !performPlayer?.isPlaying) return;
  performClicks = applySubdivision(performBaseClicks, Metronome.getSubdivision());
  restartClickScheduleFrom(performPlayer.currentTime);
}

/** Drop the armed song (a normal library play took over the player). */
export function disarmPerform() {
  if (performing) stopPerform();
  selectedPerformId = null;
  startAtSec = 0;
  renderPerformList();
}

// ─── helpers ─────────────────────────────────────────────────

function escHtml(s) {
  return String(s).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}
function escAttr(s) { return escHtml(s); }
