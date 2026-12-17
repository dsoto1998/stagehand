// ─── UI UTILITIES (pure, no DOM, no module state) ────────────
// Extracted from ui-controller.js so they can be unit-tested.

export function formatTime(sec) {
  if (!isFinite(sec)) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2,'0')}`;
}

export function formatSize(bytes) {
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
  return (bytes / (1024*1024)).toFixed(1) + ' MB';
}

// sc: { key: string, modifiers: string[] }
export function matchShortcut(e, sc) {
  if (!sc) return false;
  const mods = sc.modifiers || [];
  if (mods.includes('Ctrl')  !== (e.ctrlKey || e.metaKey)) return false;
  if (mods.includes('Shift') !== e.shiftKey) return false;
  if (mods.includes('Alt')   !== e.altKey)   return false;
  const k = sc.key;
  return e.key === k || (k.length === 1 && e.key.toLowerCase() === k.toLowerCase());
}

export function matchesQuery(track, query) {
  if (!query) return true;
  const q = query.toLowerCase();
  return (track.name   || '').toLowerCase().includes(q)
      || (track.artist || '').toLowerCase().includes(q)
      || (track.album  || '').toLowerCase().includes(q);
}

// Sort a list of tracks by field/direction.
// allTracksForYearMap: pass the full unfiltered library so album year-ordering
// stays consistent even when source is a search-filtered subset.
export function sortTracks(source, sortField, sortDir, allTracksForYearMap = source) {
  const dir = sortDir === 'asc' ? 1 : -1;
  const albumYearMap = new Map();
  if (sortField === 'album') {
    allTracksForYearMap.forEach(t => {
      const key = (t.album || '').trim();
      if (t.releaseDate && !albumYearMap.has(key)) albumYearMap.set(key, t.releaseDate);
    });
  }
  return [...source].sort((a, b) => {
    switch (sortField) {
      case 'artist': {
        const c = (a.artist || '').localeCompare(b.artist || '');
        return c !== 0 ? dir * c : (a.name || '').localeCompare(b.name || '');
      }
      case 'album': {
        const ya = albumYearMap.get((a.album || '').trim()) || '';
        const yb = albumYearMap.get((b.album || '').trim()) || '';
        if (!ya && !yb) {
          const c = (a.album || '').localeCompare(b.album || '');
          if (c !== 0) return c;
          const ta = a.trackNumber || 0, tb = b.trackNumber || 0;
          if (ta !== tb) return ta - tb;
          return (a.name || '').localeCompare(b.name || '');
        }
        if (!ya) return 1;
        if (!yb) return -1;
        const c = yb.localeCompare(ya); // newest first when dir=asc(1)
        if (c !== 0) return dir * c;
        const ca = (a.album || '').localeCompare(b.album || '');
        if (ca !== 0) return ca;
        const ta = a.trackNumber || 0, tb = b.trackNumber || 0;
        if (ta !== tb) return ta - tb;
        return (a.name || '').localeCompare(b.name || '');
      }
      case 'addedAt':  return dir * ((a.addedAt  || 0) - (b.addedAt  || 0));
      case 'duration': return dir * ((a.duration || 0) - (b.duration || 0));
      case 'bpm':      return dir * ((a.bpm || 0) - (b.bpm || 0));
      default:         return dir * (a.name || '').localeCompare(b.name || '');
    }
  });
}

/**
 * The key a song plays at in Perform. Perform keeps its own transpose per song
 * (performSemitones / performCents); until one is set it starts from the
 * song's Library key.
 * @param {object} track
 * @returns {{semitones: number, cents: number}}
 */
export function performKey(track) {
  return {
    semitones: track?.performSemitones ?? track?.semitones ?? 0,
    cents: track?.performCents ?? track?.cents ?? 0,
  };
}

/**
 * Sort the Perform song list.
 * - artist: artist A→Z (or Z→A), then that artist's albums oldest first
 *   (by the album's release date), then album track order.
 * - album: albums by release date (oldest first; desc = newest first), then track order.
 * - name / bpm / duration / timeSig: plain sort, ties by name.
 * Songs with no album/date sort after dated ones within an artist.
 * @param {object[]} tracks
 * @param {'name'|'artist'|'album'|'bpm'|'duration'|'timeSig'} field
 * @param {'asc'|'desc'} dir
 */
export function sortPerformTracks(tracks, field, dir = 'asc') {
  const d = dir === 'desc' ? -1 : 1;
  const albumKey = t => `${(t.artist || '').trim().toLowerCase()}\u0000${(t.album || '').trim().toLowerCase()}`;
  // An album's date = the earliest release date any of its tracks carries.
  const albumDate = new Map();
  for (const t of tracks) {
    if (!t.releaseDate) continue;
    const k = albumKey(t), cur = albumDate.get(k);
    const v = String(t.releaseDate);
    if (!cur || v < cur) albumDate.set(k, v);
  }
  const byName = (a, b) => (a.name || '').localeCompare(b.name || '');
  const byAlbumThenTrack = (a, b, albumDir = 1) => {
    const da = albumDate.get(albumKey(a)) || '', db = albumDate.get(albumKey(b)) || '';
    if (da !== db) {
      if (!da) return 1;   // undated albums last
      if (!db) return -1;
      return albumDir * da.localeCompare(db);
    }
    const c = (a.album || '').localeCompare(b.album || '');
    if (c !== 0) return c;
    const ta = a.trackNumber || 0, tb = b.trackNumber || 0;
    if (ta !== tb) return (ta || 9999) - (tb || 9999);
    return byName(a, b);
  };
  const bpmOf = t => t.clickTrack?.tempoBpm || t.bpm || 0;
  return [...tracks].sort((a, b) => {
    switch (field) {
      case 'artist': {
        const ea = !(a.artist || '').trim(), eb = !(b.artist || '').trim();
        if (ea !== eb) return ea ? 1 : -1; // no artist last
        const c = (a.artist || '').localeCompare(b.artist || '', undefined, { sensitivity: 'base' });
        return c !== 0 ? d * c : byAlbumThenTrack(a, b);
      }
      case 'album':    return byAlbumThenTrack(a, b, d);
      case 'bpm':      return d * (bpmOf(a) - bpmOf(b)) || byName(a, b);
      case 'duration': return d * ((a.duration || 0) - (b.duration || 0)) || byName(a, b);
      case 'timeSig':  return d * (a.timeSig || '').localeCompare(b.timeSig || '', undefined, { numeric: true }) || byName(a, b);
      default:         return d * byName(a, b);
    }
  });
}

const SUBDIV_BADGE = { 2: ['♪', 'Eighth'], 3: ['♪³', 'Triplet'], 4: ['♬', 'Sixteenth'] };
/**
 * Small badge for a song row whose Perform click subdivision differs from the
 * default (quarter). Empty string when it's the default.
 * @param {object} track
 * @returns {string} HTML
 */
export function subdivBadge(track) {
  const b = SUBDIV_BADGE[track?.performSubdiv];
  return b ? `<span class="row-subdiv-badge" title="Click subdivision: ${b[1]}" aria-label="Click subdivision: ${b[1]}">${b[0]}</span>` : '';
}
