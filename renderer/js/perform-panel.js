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

import { placeMenu, placeSubmenu } from './menus.js';
import * as LibraryManager from './library-manager.js';
import { TrackPlayer, players, stemsInfo, loadingTracks } from './track-player.js';
import { Metronome } from './metronome.js';
import { getCtx, resume } from './audio-engine.js';
import { listen, invoke } from './tauri-api.js';
import { formatTime, performKey, sortPerformTracks, subdivBadge } from './ui-utils.js';
import { buildClickSchedule, buildSegueEntrySchedule, openingNumerator, applySubdivision } from './click-utils.js';
import { ICONS } from './icons.js';
import { getCachedArtwork } from './artwork-manager.js';
import { gainFor, noteCurrent } from './loudness.js';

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
  onStemsReady: () => {},
};

// jobs: trackId -> { state, message }
const jobs = new Map();
// Guitar-stem separation jobs, same shape. Shown in the same Processing Queue.
const stemJobs = new Map();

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
let segueNext = null;      // { id, descriptor, beatOneInPrev } — the song the current one flows into
let performDescriptor = null; // the playing song's beat grid + how its schedule was built,
let performSchedOpts = null;  // so a segue set mid-song can rebuild the ending
let posOffset = 0;         // the click schedule's timeline spans gapless segues: song time + posOffset
let queued = null;         // { id, durPrev } — next song appended in the audio engine (gapless)
let queueToken = 0;
let lastProgCtx = 0;       // ctx time / song position of the latest playback_progress,
let lastProgPos = 0;       // used to place the next song's beat one on the clock

// ─── init ────────────────────────────────────────────────────

export function initPerformPanel(options = {}) {
  deps = { ...deps, ...options };

  wireOffsetSlider();
  wireAnchorControl();
  wirePerformContextMenu();
  wirePerformSortBar();

  listen('clicktrack_progress', e => onJobEvent(e.payload)).catch(() => {});
  listen('clicktrack_done', e => onJobDone(e.payload)).catch(() => {});
  listen('clicktrack_error', e => onJobEvent({ ...e.payload, stage: 'error' })).catch(() => {});
  listen('playback_progress', e => {
    if (!performing) return;
    lastProgCtx = getCtx().currentTime;
    lastProgPos = e.payload.position + posOffset;
    Metronome.reanchorClickSchedule(lastProgCtx, lastProgPos);
  }).catch(() => {});
  listen('playback_ended', () => {
    if (!performing) return;
    // Fallback hand-off when the gapless queue didn't take (small gap).
    if (segueNext && Number.isFinite(segueNext.beatOneInPrev)) continueIntoSegue();
    else stopPerform();
  }).catch(() => {});
  listen('playback_segued', e => onSegued(e.payload?.track_id)).catch(() => {});

  listen('stems_progress', e => onStemEvent(e.payload)).catch(() => {});
  listen('stems_done', e => onStemsDone(e.payload)).catch(() => {});
  listen('stems_error', e => onStemEvent({ ...e.payload, stage: 'error' })).catch(() => {});
  invoke('stems_status').then(list => {
    for (const j of list || []) stemJobs.set(j.track_id, { state: j.state === 'analyzing' ? 'separating' : j.state, message: j.message });
    renderQueue();
    updateBadge();
  }).catch(() => {});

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

/** Called by ui-controller when "Separate Guitar Stem" is dispatched. */
export function markStemsQueued(trackIds) {
  for (const id of trackIds) stemJobs.set(id, { state: 'queued' });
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

function onStemEvent(payload) {
  if (!payload || !payload.track_id) return;
  // The sidecar also reports 'loading' / 'writing'; fold them into the stages the UI knows.
  const stage = payload.stage === 'loading' ? 'decoding' : payload.stage === 'writing' ? 'separating' : payload.stage;
  stemJobs.set(payload.track_id, { state: stage, message: payload.message || null });
  renderQueue();
  updateBadge();
  if (payload.stage === 'error' && payload.message && payload.message !== 'cancelled') {
    const t = deps.getTracks().find(x => x.id === payload.track_id);
    deps.notify(`Guitar separation failed for "${t?.name || payload.track_id}": ${payload.message}`, 'error');
  }
}

async function onStemsDone(payload) {
  const { track_id, rest, guitar } = payload;
  stemJobs.set(track_id, { state: 'done' });
  updateBadge();
  const track = deps.getTracks().find(t => t.id === track_id);
  const stems = { status: 'ready', rest, guitar, generatedAt: Date.now() };
  if (track) track.stems = stems;
  try { await LibraryManager.saveMeta({ id: track_id, stems }); } catch (e) { console.warn('saveMeta stems failed', e); }
  deps.onStemsReady(track_id, { rest, guitar });
  deps.notify(`Guitar stem ready: "${track?.name || track_id}"`, 'success');
  renderQueue();
}

async function onJobDone(payload) {
  const { track_id, numerator, tempo_bpm, engine, kept_existing } = payload;
  jobs.set(track_id, { state: 'done' });
  updateBadge();

  const track = deps.getTracks().find(t => t.id === track_id);
  const clickTrack = {
    status: 'ready',
    numerator: numerator || 4,
    tempoBpm: tempo_bpm || null,
    generatedAt: Date.now(),
    ...(engine ? { engine } : {}),
  };
  const meta = { id: track_id, clickTrack };
  if (track && !track.timeSig && numerator) meta.timeSig = `${numerator}/4`;

  if (track) {
    track.clickTrack = clickTrack;
    if (meta.timeSig) track.timeSig = meta.timeSig;
  }
  try { await LibraryManager.saveMeta(meta); } catch (e) { console.warn('saveMeta clickTrack failed', e); }

  deps.notify(
    kept_existing
      ? `Kept the tempo map for "${track?.name || track_id}" (made with Claude Code - not overwritten)`
      : `Click track ready: "${track?.name || track_id}"`,
    'success');
  deps.onClickTrackReady(track_id);
  renderQueue();
  renderPerformList();
}

// ─── Processing Queue panel ──────────────────────────────────

const STAGE_LABEL = {
  queued: 'Queued', decoding: 'Decoding…', analyzing: 'Analyzing…', separating: 'Separating…', done: 'Done', error: 'Failed',
};

function renderQueue() {
  const list = document.getElementById('queue-list');
  if (!list) return;
  const tracksById = new Map(deps.getTracks().map(t => [t.id, t]));
  const entries = [
    ...[...jobs.entries()].map(([id, j]) => ({ id, j, kind: 'click' })),
    ...[...stemJobs.entries()].map(([id, j]) => ({ id, j, kind: 'stems' })),
  ];

  if (!entries.length) {
    list.innerHTML = '<div class="perform-empty">No jobs yet. Click tracks and guitar stems you request from the Library show up here.</div>';
    return;
  }

  list.innerHTML = entries.map(({ id, j, kind }) => {
    const t = tracksById.get(id);
    const name = (t?.name || id) + (kind === 'stems' ? ' — guitar stem' : '');
    const active = j.state === 'decoding' || j.state === 'analyzing' || j.state === 'separating';
    const pct = j.state === 'done' ? 100 : (j.state === 'analyzing' || j.state === 'separating') ? 66 : j.state === 'decoding' ? 25 : j.state === 'queued' ? 8 : 0;
    const label = j.state === 'error' ? (j.message || 'Failed') : STAGE_LABEL[j.state] || j.state;
    return `
      <div class="queue-row ${j.state}">
        <div class="queue-row-name" title="${escAttr(name)}">${escHtml(name)}</div>
        <div class="queue-row-bar"><div class="queue-row-fill ${active ? 'anim' : ''}" style="width:${pct}%"></div></div>
        <div class="queue-row-state">${escHtml(label)}</div>
        ${j.state === 'queued' || j.state === 'error'
          ? `<button class="queue-row-x" data-cancel="${escAttr(id)}" data-kind="${kind}" title="Remove" aria-label="Remove from queue"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg></button>`
          : '<span class="queue-row-x-spacer"></span>'}
      </div>`;
  }).join('');

  if (!list.dataset.wired) {
    // One delegated listener: rows are redrawn on every job event, so a click
    // that straddles a redraw still lands.
    list.dataset.wired = '1';
    list.addEventListener('click', e => {
      const btn = e.target.closest('[data-cancel]');
      if (!btn) return;
      const id = btn.dataset.cancel;
      if (btn.dataset.kind === 'stems') {
        invoke('stems_cancel', { trackId: id }).catch(() => {});
        stemJobs.delete(id);
      } else {
        invoke('clicktrack_cancel', { trackId: id }).catch(() => {});
        jobs.delete(id);
      }
      renderQueue();
      updateBadge();
    });
  }
}

function updateBadge() {
  const badge = document.getElementById('queue-badge');
  if (!badge) return;
  const busy = j => j.state !== 'done' && j.state !== 'error';
  const active = [...jobs.values()].filter(busy).length + [...stemJobs.values()].filter(busy).length;
  badge.textContent = String(active);
  badge.classList.toggle('hidden', active === 0);
}

// ─── Perform panel ───────────────────────────────────────────

function performTracks() {
  return deps.getTracks().filter(t => t.clickTrack?.status === 'ready' && t.filePath);
}

// Sort order for the Perform list (header buttons), remembered across launches.
const SORT_KEY = 'stagehand_perform_sort';
const SORT_FIELDS = ['name', 'artist', 'album', 'bpm', 'timeSig', 'duration'];
let performSort = (() => {
  try {
    const v = JSON.parse(localStorage.getItem(SORT_KEY) || 'null');
    if (v && SORT_FIELDS.includes(v.field) && (v.dir === 'asc' || v.dir === 'desc')) return v;
  } catch { /* ignore */ }
  return { field: 'artist', dir: 'asc' };
})();

function wirePerformSortBar() {
  const bar = document.getElementById('perform-sort-bar');
  if (!bar) return;
  bar.addEventListener('click', e => {
    const btn = e.target.closest('[data-sort]');
    if (!btn) return;
    const field = btn.dataset.sort;
    performSort = performSort.field === field
      ? { field, dir: performSort.dir === 'asc' ? 'desc' : 'asc' }
      : { field, dir: 'asc' };
    localStorage.setItem(SORT_KEY, JSON.stringify(performSort));
    renderPerformList();
  });
}

function paintPerformSortBar() {
  document.querySelectorAll('#perform-sort-bar [data-sort]').forEach(b => {
    const on = b.dataset.sort === performSort.field;
    b.dataset.label ??= b.textContent.trim();
    b.classList.toggle('active', on);
    b.innerHTML = escHtml(b.dataset.label)
      + (on ? `<span class="lib-sort-dir">${performSort.dir === 'asc' ? '↑' : '↓'}</span>` : '');
    b.setAttribute('aria-sort', on ? (performSort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
  });
}

/**
 * The saved clickTrack.tempoBpm / numerator are copied from the beat map when
 * it's first made. A map rebuilt outside the app (tempo-map tool) leaves them
 * stale, so re-read each song's map once per session (and on every play) and
 * fix the saved values when they no longer match.
 */
const _metaChecked = new Set();
function syncClickTrackMeta(track, descriptor) {
  if (!track?.clickTrack || !descriptor) return false;
  const ct = track.clickTrack;
  const bpm = Number.isFinite(descriptor.tempoBpm) ? descriptor.tempoBpm : null;
  const num = Number.isFinite(descriptor.numerator) ? descriptor.numerator : null;
  const bpmOff = bpm != null && Math.round(bpm * 10) !== Math.round((ct.tempoBpm ?? -1) * 10);
  const numOff = num != null && num !== ct.numerator;
  if (!bpmOff && !numOff) return false;
  const clickTrack = { ...ct, ...(bpmOff ? { tempoBpm: bpm } : {}), ...(numOff ? { numerator: num } : {}) };
  track.clickTrack = clickTrack;
  LibraryManager.saveMeta({ id: track.id, clickTrack }).catch(e => console.warn('saveMeta clickTrack sync failed', e));
  return true;
}

let _metaSweep = null;
function sweepClickTrackMeta(tracks) {
  const todo = tracks.filter(t => !_metaChecked.has(t.id));
  if (!todo.length || _metaSweep) return;
  todo.forEach(t => _metaChecked.add(t.id));
  _metaSweep = Promise.all(todo.map(t =>
    invoke('clicktrack_get', { trackId: t.id }).then(d => syncClickTrackMeta(t, d)).catch(() => false)))
    .then(changed => { _metaSweep = null; if (changed.some(Boolean)) renderPerformList(); });
}

function renderPerformList() {
  const list = document.getElementById('perform-list');
  if (!list) return;
  sweepClickTrackMeta(performTracks());
  const rows = sortPerformTracks(performTracks(), performSort.field, performSort.dir);
  paintPerformSortBar();
  document.getElementById('perform-sort-bar')?.classList.toggle('hidden', !rows.length);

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
      <div class="track-row perform-row${loaded ? ' playing' : ''}${t.id === performSelId && !loaded ? ' selected' : ''}${loadingTracks.has(t.id) ? ' is-loading' : ''}" data-id="${escAttr(t.id)}">
        <div class="row-art${art ? '' : ' row-art-empty'}">${art ? `<img src="${escAttr(art)}" alt="">` : ''}</div>
        <div class="row-play-area">
          <div class="row-play-indicator"></div>
          <button class="row-play-btn" data-id="${escAttr(t.id)}" aria-label="${playingNow ? 'Pause' : 'Play'}">${playingNow ? ICONS.pause : ICONS.play}</button>
        </div>
        <div class="row-name-col"><div class="row-name">${escHtml(t.name)}</div>${t.stems?.status === 'ready' ? `<span class="row-stems-badge" title="Guitar stem separated">${ICONS.guitar}</span>` : ''}${subdivBadge(t)}${segueLabel(t)}</div>
        <div class="row-artist">${escHtml(t.artist || '')}</div>
        <div class="row-album">${escHtml(t.album || '')}</div>
        <div class="row-bpm">${escHtml(bpm)}</div>
        <div class="row-timesig">${escHtml(t.timeSig || '')}</div>
        <div class="row-dur">${t.duration ? formatTime(t.duration) : '--:--'}</div>
      </div>`;
  }).join('');

  wirePerformListClicks(list);
}

// Click selects a row; double-click or the row's play button plays it (same as Library).
let performSelId = null;
function wirePerformListClicks(list) {
  if (list.dataset.clicksWired) return;
  list.dataset.clicksWired = '1';
  list.addEventListener('click', e => {
    const row = e.target.closest('.perform-row');
    if (!row) return;
    if (e.target.closest('.row-play-btn')) { e.stopPropagation(); activatePerformRow(row.dataset.id); return; }
    performSelId = row.dataset.id;
    list.querySelectorAll('.perform-row').forEach(r => r.classList.toggle('selected', r.dataset.id === performSelId));
  });
  list.addEventListener('dblclick', e => {
    const row = e.target.closest('.perform-row');
    if (!row || e.target.closest('.row-play-btn')) return;
    activatePerformRow(row.dataset.id);
  });
}

/** "→ Next Song" under a row's name when it segues into another song. */
function segueLabel(t) {
  const next = t.segueTo && performTracks().find(x => x.id === t.segueTo);
  return next ? `<div class="row-segue">→ ${escHtml(next.name)}</div>` : '';
}

// ─── right-click menu: Play / Segue Into › / Remove Segue / Click Subdivision › ─────

let ctxTrackId = null;

function wirePerformContextMenu() {
  const list = document.getElementById('perform-list');
  const menu = document.getElementById('perform-ctx-menu');
  const sub = document.getElementById('perform-segue-submenu');
  const subdivSub = document.getElementById('perform-subdiv-submenu');
  if (!list || !menu || !sub || !subdivSub) return;
  const hide = () => { menu.classList.remove('show'); sub.classList.remove('show'); subdivSub.classList.remove('show'); };
  const showSub = (which, item) => {
    if (which === 'segue') { subdivSub.classList.remove('show'); if (!sub.classList.contains('show')) showSegueSubmenu(item); }
    else if (which === 'subdiv') { sub.classList.remove('show'); if (!subdivSub.classList.contains('show')) showSubdivSubmenu(item); }
    else { sub.classList.remove('show'); subdivSub.classList.remove('show'); }
  };

  list.addEventListener('contextmenu', e => {
    const row = e.target.closest('.perform-row');
    if (!row) return;
    e.preventDefault();
    e.stopPropagation();
    ctxTrackId = row.dataset.id;
    const t = deps.getTracks().find(x => x.id === ctxTrackId);
    menu.querySelector('[data-perform-action="unsegue"]').classList.toggle('ctx-hidden', !t?.segueTo);
    sub.classList.remove('show');
    subdivSub.classList.remove('show');
    placeMenu(menu, e.clientX, e.clientY);
  });

  menu.addEventListener('click', e => {
    const action = e.target.closest('[data-perform-action]')?.dataset.performAction;
    if (!action || !ctxTrackId) return;
    if (action === 'segue' || action === 'subdiv') {
      e.stopPropagation();
      showSub(action, e.target.closest('.ctx-item'));
      return;
    }
    hide();
    if (action === 'play') activatePerformRow(ctxTrackId);
    else if (action === 'unsegue') setSegue(ctxTrackId, null);
  });

  menu.addEventListener('mouseover', e => {
    const item = e.target.closest('.ctx-item');
    if (!item) return;
    showSub(item.dataset.performAction, item);
  });

  subdivSub.addEventListener('click', e => {
    const n = parseInt(e.target.closest('[data-subdiv]')?.dataset.subdiv, 10);
    if (!n || !ctxTrackId) return;
    hide();
    deps.onSetSubdivision?.(ctxTrackId, n);
  });

  sub.addEventListener('click', e => {
    const id = e.target.closest('[data-segue-id]')?.dataset.segueId;
    if (!id || !ctxTrackId) return;
    hide();
    setSegue(ctxTrackId, id);
  });

  document.addEventListener('click', hide);
  document.addEventListener('contextmenu', e => { if (!e.target.closest('.perform-row')) hide(); });
  list.addEventListener('scroll', hide);
}

function showSubdivSubmenu(anchorItem) {
  const subdivSub = document.getElementById('perform-subdiv-submenu');
  const t = deps.getTracks().find(x => x.id === ctxTrackId);
  const cur = [1, 2, 3, 4].includes(t?.performSubdiv) ? t.performSubdiv : 1;
  subdivSub.querySelectorAll('[data-subdiv]').forEach(el => el.classList.toggle('current', +el.dataset.subdiv === cur));
  placeSubmenu(subdivSub, anchorItem);
}

function showSegueSubmenu(anchorItem) {
  const sub = document.getElementById('perform-segue-submenu');
  const t = deps.getTracks().find(x => x.id === ctxTrackId);
  const others = performTracks().filter(x => x.id !== ctxTrackId);
  sub.innerHTML = others.length
    ? others.map(x => `<div class="ctx-item${t?.segueTo === x.id ? ' current' : ''}" data-segue-id="${escAttr(x.id)}" title="${escAttr(x.name)}">${escHtml(x.name)}</div>`).join('')
    : '<div class="ctx-item ctx-disabled">No other songs</div>';
  placeSubmenu(sub, anchorItem);
}

/** Link `id` to flow straight into `nextId` (null = no segue). Saved on the
 * track record, so chains (A → B → C) are remembered for every future play. */
async function setSegue(id, nextId) {
  const track = deps.getTracks().find(t => t.id === id);
  if (!track) return;
  track.segueTo = nextId || null;
  try { await LibraryManager.saveMeta({ id, segueTo: track.segueTo }); } catch (e) { console.warn('saveMeta segueTo failed', e); }
  renderPerformList();
  if (performing && performTrackId === id) refreshLiveSegue();
}

/** The playing song's segue changed: rebuild its ending (count-in or not) and
 * what follows, without restarting the song. */
async function refreshLiveSegue() {
  if (!performing || !performDescriptor) return;
  const id = performTrackId;
  const track = deps.getTracks().find(t => t.id === id);
  const nextUp = await prepareSegue(track);
  if (!performing || performTrackId !== id || !performDescriptor) return;
  segueNext = nextUp ? { ...nextUp, beatOneInPrev: null } : null;
  queued = null;
  rebuildMergedSchedule();
  if (performPlayer?.isPlaying) Metronome.replaceClickSchedule(performClicks);
  armGapless();
}

/**
 * Click list for the playing song, on the schedule's timeline (song time +
 * posOffset). With a segue its last 2 bars count the next song in; once the
 * next song is queued gaplessly, its clicks follow straight on.
 */
function rebuildMergedSchedule() {
  const o = performSchedOpts || {};
  const opts = { anchorOverrideSec: o.anchorOverrideSec, songDuration: o.songDuration, segueNumerator: segueNext?.numerator };
  let nextEntry = null;
  if (segueNext && queued && queued.id === segueNext.id) {
    nextEntry = buildSegueEntrySchedule(segueNext.descriptor, {});
    opts.segueBeatOne = queued.durPrev + nextEntry.beatOne;
  }
  const cur = o.entry
    ? buildSegueEntrySchedule(performDescriptor, opts)
    : buildClickSchedule(performDescriptor, { countOffBars: 2, ...opts });
  if (segueNext) segueNext.beatOneInPrev = Number.isFinite(cur.segueBeatOne) ? cur.segueBeatOne : null;
  const shift = (cs, d) => (d ? cs.map(c => ({ ...c, songT: c.songT + d })) : cs);
  let merged = shift(cur.clicks, posOffset);
  if (nextEntry) merged = merged.concat(shift(nextEntry.clicks, posOffset + queued.durPrev));
  performBaseClicks = merged;
  performClicks = applySubdivision(merged, Metronome.getSubdivision());
  return cur;
}

/** Queue the next song in the audio engine right behind this one (gapless). */
async function armGapless() {
  const token = ++queueToken;
  if (!performing || !segueNext) {
    queued = null;
    invoke('audio_queue_next', { trackId: null }).catch(() => {});
    return;
  }
  const next = deps.getTracks().find(t => t.id === segueNext.id);
  if (!next) return;
  const st = stemsInfo.get(next.id);
  let durPrev;
  try {
    durPrev = await invoke('audio_queue_next', {
      trackId: next.id,
      path: next.filePath,
      restPath: st?.rest ?? null,
      guitarPath: st?.guitar ?? null,
      guitarLevel: st ? st.level : null,
      semitones: performKey(next).semitones,
      cents: performKey(next).cents,
      speed: 1.0,
      gain: gainFor(next.id),
    });
  } catch (e) {
    if (token !== queueToken || !performing) return;
    if (String(e).includes('not_playing')) setTimeout(() => { if (token === queueToken) armGapless(); }, 400);
    else console.warn('[stagehand] gapless queue failed, will hand off at song end:', e);
    return;
  }
  if (token !== queueToken || !performing || !segueNext || segueNext.id !== next.id) return;
  queued = { id: next.id, durPrev };
  rebuildMergedSchedule();
  Metronome.replaceClickSchedule(performClicks);
}

/** The audio engine just switched to the queued song — follow it. */
async function onSegued(trackId) {
  if (!performing || !queued || queued.id !== trackId || !segueNext) return;
  const prevPlayer = performPlayer;
  posOffset += queued.durPrev;
  const s = segueNext;
  queued = null;
  segueNext = null;
  ++queueToken;
  const track = deps.getTracks().find(t => t.id === trackId);
  if (prevPlayer) { prevPlayer.isPlaying = false; prevPlayer.pauseOffset = 0; }
  performTrackId = trackId;
  selectedPerformId = trackId;
  startAtSec = 0;
  performDescriptor = s.descriptor;
  performSchedOpts = { entry: true, anchorOverrideSec: undefined, songDuration: track?.nativeDuration || track?.duration || undefined };
  performPlayer = players[trackId] || (players[trackId] = new TrackPlayer(trackId));
  performPlayer.semitones = performKey(track).semitones;
  performPlayer.cents = performKey(track).cents;
  performPlayer.volume = track?.volume !== undefined ? track.volume : 1.0;
  performPlayer._masterVolume = deps.getMasterVolume();
  noteCurrent(trackId);
  performPlayer.adoptSegue(track?.nativeDuration || track?.duration || 0);
  deps.onBeforePerform(trackId);
  renderPerformList();
  refreshAnchorControl(track);
  // Chain on: this song may segue into another.
  const nextUp = await prepareSegue(track);
  if (!performing || performTrackId !== trackId) return;
  segueNext = nextUp ? { ...nextUp, beatOneInPrev: null } : null;
  rebuildMergedSchedule();
  Metronome.replaceClickSchedule(performClicks);
  armGapless();
}

/** Load what the next song needs before this one ends: its beat grid (for the
 * count-in in this song's last bars) and its decoded audio (prefetch cache). */
async function prepareSegue(track) {
  const next = track.segueTo && performTracks().find(t => t.id === track.segueTo);
  if (!next) return null;
  try {
    const descriptor = await invoke('clicktrack_get', { trackId: next.id });
    if (syncClickTrackMeta(next, descriptor)) renderPerformList();
    invoke('audio_prefetch', {
      path: next.filePath,
      trackId: next.id,
      cachedPeaks: next.peaks ?? null,
      cachedDuration: next.nativeDuration ?? null,
      keepFile: true,
    }).catch(e => console.warn('[stagehand] segue prefetch failed:', e));
    return { id: next.id, descriptor, numerator: openingNumerator(descriptor) };
  } catch (e) {
    console.warn('[stagehand] segue: next song has no click data', e);
    return null;
  }
}

/** The current song just ended: start the next one so its beat one lands
 * exactly where this song's count-in pointed — no count-off of its own. */
function continueIntoSegue() {
  const s = segueNext;
  segueNext = null;
  const beatOneCtx = lastProgCtx + (s.beatOneInPrev + posOffset - lastProgPos); // click offset is added by the scheduler
  if (startWatchRaf) { cancelAnimationFrame(startWatchRaf); startWatchRaf = null; }
  Metronome.stopClickSchedule(); // already-scheduled clicks still sound
  performPlayer = null;
  performing = false;
  selectedPerformId = s.id;
  startAtSec = 0;
  const t = deps.getTracks().find(x => x.id === s.id);
  refreshAnchorControl(t);
  startPerform({ segue: { descriptor: s.descriptor, beatOneCtx } });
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

async function startPerform(entry = null) {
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

  let descriptor = entry?.segue?.descriptor;
  if (!descriptor) {
    try {
      descriptor = await invoke('clicktrack_get', { trackId: id });
      const t = deps.getTracks().find(x => x.id === id);
      if (syncClickTrackMeta(t, descriptor)) renderPerformList();
    } catch (e) {
      starting = false;
      deps.notify('Could not read click track data — try regenerating it', 'error');
      return;
    }
  }
  const anchorOverrideSec = TRIM_CONTROLS_ENABLED ? track.clickTrack?.anchorOverrideSec : undefined;
  const songDuration = track.nativeDuration || track.duration || undefined;
  // Segue: this song flows into the next one, whose count-in is our last 2 bars.
  const nextUp = await prepareSegue(track);
  performDescriptor = descriptor;
  performSchedOpts = { entry: !!entry?.segue, anchorOverrideSec, songDuration };
  posOffset = 0;
  queued = null;
  ++queueToken;
  segueNext = nextUp ? { ...nextUp, beatOneInPrev: null } : null;
  const sched = rebuildMergedSchedule();
  // Inherit the metronome panel's Subdivision (volume + accent are read live
  // by Metronome itself, so they already apply to Perform clicks).
  sched.clicks = performClicks; // rebuildMergedSchedule set the base + subdivided lists
  if (!sched.clicks.length) {
    starting = false;
    deps.notify('Click track has no beats', 'error');
    return;
  }

  // Scrubbed to a test point: skip the count-off entirely, jump straight in.
  // Only clicks at/after the scrub point are scheduled; audio starts immediately
  // instead of waiting for the count-off's usual lead-in.
  const startFrom = !entry && startAtSec > 0.05 ? startAtSec : 0;
  const scheduledClicks = startFrom > 0 ? sched.clicks.filter(c => c.songT >= startFrom) : sched.clicks;
  const anchorSongTime = startFrom > 0 ? startFrom : sched.firstClickSongTime;
  if (!scheduledClicks.length) {
    starting = false;
    deps.notify('Seek position is past the last click — move it earlier', 'error');
    return;
  }

  deps.onBeforePerform(id);

  performPlayer = players[id] || (players[id] = new TrackPlayer(id));
  performPlayer.semitones = performKey(track).semitones;
  performPlayer.cents = performKey(track).cents;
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

    // Segue entry: beat one is already fixed on the clock by the previous song.
    lastProgCtx = 0;
    const anchorCtx = entry?.segue ? Math.max(entry.segue.beatOneCtx, ctx.currentTime + 0.02) : ctx.currentTime + 0.2;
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
        startWatchRaf = null;
        startSongAudio(startFrom, effVol);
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

/** Start the song's audio at `fromSec`. A seek that lands while the start is
 * still in flight is applied once it begins, so it is never dropped. */
let audioStarting = false;
let pendingSeekSec = null;
function startSongAudio(fromSec, effVol) {
  const player = performPlayer;
  audioStarting = true;
  pendingSeekSec = null;
  player.play(fromSec, effVol)
    .then(() => {
      audioStarting = false;
      if (!performing || performPlayer !== player) return;
      if (pendingSeekSec != null) {
        const sec = pendingSeekSec;
        pendingSeekSec = null;
        if (player.duration) player.seek(sec / player.duration).then(() => performSeek(sec)).catch(() => {});
        return;
      }
      armGapless();
    })
    .catch(e => {
      audioStarting = false;
      console.error('[stagehand] Perform song playback failed:', e);
      deps.notify('Could not start song playback: ' + (e?.message || e), 'error');
    });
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
  audioStarting = false;
  pendingSeekSec = null;
  Metronome.stopClickSchedule();
  if (performPlayer) { performPlayer.stop(true).catch(() => {}); }
  performPlayer = null;
  performTrackId = null;
  performClicks = null;
  performBaseClicks = null;
  performDescriptor = null;
  performSchedOpts = null;
  segueNext = null;
  queued = null;
  posOffset = 0;
  ++queueToken;
  if (!keepPosition) startAtSec = 0;
  renderPerformList();
  if (wasPerforming) deps.onPerformStopped();
}

export function isPerforming() { return performing; }

/** True while Perform owns playback, including the hand-off into a segue's next song. */
export function isPerformEngaged() { return performing || starting; }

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
  if (performing && !performPlayer?.isPlaying) {
    // Song audio is starting right now: apply the seek as soon as it's running.
    if (audioStarting) { pendingSeekSec = sec; return; }
    // Still in the count-off (song audio hasn't begun): the user is overriding
    // it. Drop the rest of the count-off and start the song right at the seek
    // point; click + guide voice carry on from there (voice cues ride on the
    // clicks themselves, so later count-ins still speak).
    if (startWatchRaf) { cancelAnimationFrame(startWatchRaf); startWatchRaf = null; }
    startAtSec = sec;
    restartClickScheduleFrom(sec + posOffset);
    startSongAudio(sec, performPlayer.volume * deps.getMasterVolume());
    return;
  }
  startAtSec = sec;
  // The player itself was already seeked by the caller; only the click
  // schedule needs rebuilding (see restartClickScheduleFrom).
  if (performing) {
    // The seek rebuilt the engine's sink, dropping a queued next song: re-queue.
    if (segueNext) { queued = null; rebuildMergedSchedule(); setTimeout(armGapless, 300); }
    restartClickScheduleFrom(sec + posOffset);
  }
}

/** The metronome panel's Subdivision changed - re-voice the running click right away. */
export function performResubdivide() {
  if (!performing || !performBaseClicks) return;
  performClicks = applySubdivision(performBaseClicks, Metronome.getSubdivision());
  // Same timing map, new click list: works during the count-off too, where there
  // is no song position to restart from.
  Metronome.replaceClickSchedule(performClicks);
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
