// ─── CLICK-TRACK UTILITIES (pure, no DOM / no Web Audio) ──────
//
// Shared by perform-panel.js and unit-tested in tests/click-utils.test.js.
// A "beat descriptor" is what the BeatNet sidecar writes:
//   { version, beats: [{ t, pos }], numerator, tempoBpm }
// where `t` is seconds on the song's own audio timeline and `pos` is the
// 1-indexed position of the beat within its bar (1 = downbeat).

/**
 * Number of beats in the song's first complete bar = gap between the first two
 * downbeats. Falls back to the widest position seen, then 4.
 */
export function deriveNumerator(positions) {
  const downbeats = [];
  for (let i = 0; i < positions.length; i++) if (positions[i] === 1) downbeats.push(i);
  if (downbeats.length >= 2) {
    const n = downbeats[1] - downbeats[0];
    if (n >= 2 && n <= 12) return n;
  }
  const seenMax = positions.reduce((m, p) => Math.max(m, p), 0);
  if (seenMax >= 2 && seenMax <= 12) return seenMax;
  return 4;
}

/** Median of a numeric array (does not mutate input). */
export function median(xs) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Tempo (BPM) of the opening — median of the first `window` inter-beat
 * intervals. Used to space the count-off evenly.
 */
export function openingInterval(beats, window = 4) {
  const diffs = [];
  for (let i = 1; i < beats.length && i <= window; i++) {
    const d = beats[i].t - beats[i - 1].t;
    if (d > 0) diffs.push(d);
  }
  if (!diffs.length) return 0.5;
  return median(diffs);
}

/**
 * Normalise descriptor `meters` ([[t, n]] or [{t, numerator}]) into a sorted
 * [{t, n}] list, or null when absent/invalid.
 */
export function normalizeMeters(meters) {
  if (!Array.isArray(meters)) return null;
  const out = [];
  for (const m of meters) {
    const t = Array.isArray(m) ? m[0] : m?.t;
    const n = Math.round(Array.isArray(m) ? m[1] : (m?.numerator ?? m?.n));
    if (Number.isFinite(t) && n >= 1 && n <= 12) out.push({ t, n });
  }
  if (!out.length) return null;
  return out.sort((a, b) => a.t - b.t);
}

/** Beats per bar in effect at song time `t` (a change at t counts from t). */
export function meterAt(meters, t, fallback = 4) {
  let n = fallback;
  if (!meters) return n;
  for (const m of meters) {
    if (m.t <= t + 0.02) n = m.n; else break;
  }
  return n;
}

/** Index of the beat in `beats` whose time is closest to `t`. */
function nearestBeatIndex(beats, t) {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < beats.length; i++) {
    const d = Math.abs(beats[i].t - t);
    if (d < bestDist) { bestDist = d; bestIdx = i; }
  }
  return bestIdx;
}

/**
 * Replace the run-up to a mid-song tempo change with a count-off in the NEW
 * tempo, landing exactly on the new section's first downbeat.
 *
 * Why: when a song changes tempo mid-piece, the clicks leading into the change
 * are in the OLD tempo, so a player gets no usable preparation — the new
 * section simply arrives. A live band counts the new tempo in. This does the
 * same: for each tempo change the sidecar reports in `tempoSegments`, the
 * clicks in the bar(s) before the change are dropped and replaced by evenly
 * spaced count-off clicks at the new tempo.
 *
 * Generic by construction — it is driven entirely by the reported segments, so
 * it fires on any song with a detected tempo change and does nothing on a song
 * without one.
 *
 * @param clicks     chronological [{songT, accent, countOff}]
 * @param beats      descriptor beats [{t, pos}]
 * @param segments   descriptor tempoSegments [{startT, endT, tempoBpm, confident}]
 * @param numerator  beats per bar
 * @param opts.minChangeRatio  ignore tempo differences smaller than this (default 4%)
 * @param opts.bars            bars of count-off to insert (default 1)
 */
export function applyTempoChangeCountOffs(clicks, beats, segments, numerator, opts = {}) {
  const minChangeRatio = opts.minChangeRatio ?? 0.04;
  const bars = Math.max(1, opts.bars ?? 1);
  if (!Array.isArray(segments) || segments.length < 2 || !beats.length) return clicks;

  let out = clicks;
  for (let i = 1; i < segments.length; i++) {
    const prev = segments[i - 1];
    const seg = segments[i];
    if (!(prev.tempoBpm > 0) || !(seg.tempoBpm > 0)) continue;
    // Only a real tempo change, not drift within one section.
    if (Math.abs(seg.tempoBpm - prev.tempoBpm) / prev.tempoBpm < minChangeRatio) continue;

    // Land the count-off on the new section's first downbeat, so the band comes
    // in on beat one rather than mid-bar.
    let startIdx = -1;
    for (let k = 0; k < beats.length; k++) {
      if (beats[k].t >= seg.startT - 1e-6) { startIdx = k; break; }
    }
    if (startIdx < 0) continue;
    let downIdx = -1;
    for (let k = startIdx; k < beats.length && k < startIdx + numerator * 2; k++) {
      if (beats[k].pos === 1) { downIdx = k; break; }
    }
    const beatOne = beats[downIdx >= 0 ? downIdx : startIdx].t;

    const interval = 60 / seg.tempoBpm;
    const count = bars * numerator;
    const from = beatOne - count * interval;
    if (from < 0) continue;

    // Drop whatever clicks occupied that span (they are in the old tempo) and
    // put an even count-off at the new tempo in their place.
    const kept = out.filter(c => c.songT < from - 1e-9 || c.songT >= beatOne - 1e-9);
    const countOff = [];
    for (let k = count; k >= 1; k--) {
      countOff.push({
        songT: beatOne - k * interval,
        accent: k % numerator === 0,
        countOff: true,
      });
    }
    out = [...kept, ...countOff].sort((a, b) => a.songT - b.songT);
  }
  return out;
}

/**
 * Build the full click schedule for a Perform session.
 *
 * @param descriptor  sidecar output ({ beats, numerator, tempoBpm, anchorT? })
 *   `anchorT` (seconds, optional) is the sidecar's energy-confidence guess at
 *   which downbeat is the "real" start of the song (see beat_detect.pick_anchor)
 *   — used when it's more trustworthy than BeatNet's own (musically arbitrary)
 *   first pos===1 label.
 * @param opts.countOffBars  minimum bars of count-off before beat 1 (default 2) —
 *   grows automatically if beat 1 sits further into the file than that reaches
 * @param opts.anchorOverrideSec  manual override (seconds, song timeline) for
 *   where "beat 1" really is — wins over everything else, incl. descriptor.anchorT.
 *
 * Optional descriptor fields (hand-made tempo maps):
 *   `meters` [[t, n]] — time-signature changes. Bars restart at each change, a
 *     count-in run is accented and voiced in the meter it counts into (a 6/8
 *     count says "1 . . 2 . . 1 2 3 4 5 6"), and the beat a count-in lands on is
 *     always beat one.
 *   `silentBefore` (seconds) — no click at all before this song time (the
 *     count-off starts there instead of reaching back to the file start).
 * @returns {{
 *   interval0: number,            // seconds between count-off clicks
 *   countOffCount: number,        // number of count-off clicks
 *   firstClickSongTime: number,   // song-timeline seconds of the earliest click (may be < 0)
 *   songStartDelay: number,       // seconds from first click until song audio must start
 *   beatOne: number,              // song seconds of beat one (the resolved anchor)
 *   segueBeatOne: number|null,    // with opts.segueNumerator: where the next song's beat one lands
 *   clicks: {songT:number, accent:boolean, countOff:boolean}[]  // chronological
 * }}
 * @param opts.segueNumerator  this song segues into another whose opening bar has
 *   this many beats: the last two bars become its count-in
 * @param opts.segueBeatOne  exact time (s, this song's timeline) of the next song's
 *   beat one when known (gapless queue: this song's length + next song's anchor)
 * @param opts.songDuration  recording length (s); a final click at the very end
 *   becomes the next song's beat one instead of a click
 */
export function buildClickSchedule(descriptor, opts = {}) {
  const countOffBars = opts.countOffBars ?? 2;
  const beats = descriptor.beats || [];
  if (beats.length < 2) {
    return { interval0: 0.5, countOffCount: 0, firstClickSongTime: 0, songStartDelay: 0, beatOne: 0, segueBeatOne: null, clicks: [] };
  }
  const baseNumerator = descriptor.numerator || deriveNumerator(beats.map(b => b.pos));
  const meters = normalizeMeters(descriptor.meters);

  // Anchor priority: explicit manual marker > sidecar's energy-confidence guess
  // > BeatNet's own first true downbeat > first detected beat at all. Anchoring
  // the count-off's last click here — not just to the first detected beat —
  // avoids a short/incomplete bar after the count-off when BeatNet starts
  // mid-bar (pickup beats).
  const firstDownbeatIdx = beats.findIndex(b => b.pos === 1);
  const hasOverride = Number.isFinite(opts.anchorOverrideSec);
  const hasAutoAnchor = Number.isFinite(descriptor.anchorT);
  const beat1 = hasOverride ? opts.anchorOverrideSec
    : hasAutoAnchor ? descriptor.anchorT
    : firstDownbeatIdx >= 0 ? beats[firstDownbeatIdx].t
    : beats[0].t;
  // Count-off (and, without `meters`, the whole song) uses the meter at beat one.
  const numerator = meterAt(meters, beat1, baseNumerator);

  // Accent (the loud "beat one" click) is keyed off *index* distance from the
  // resolved anchor, not raw time division — a fixed interval extrapolated
  // across a whole song would drift out of phase with any real tempo wobble,
  // while an index offset rides along with BeatNet's own per-beat tracking.
  const anchorIdx = (hasOverride || hasAutoAnchor) ? nearestBeatIndex(beats, beat1)
    : firstDownbeatIdx >= 0 ? firstDownbeatIdx
    : 0;
  const isAccentIdx = i => (((i - anchorIdx) % numerator) + numerator) % numerator === 0;

  // Tempo for count-off spacing: sample near the resolved anchor, not always
  // the start of the array — a manual/auto anchor can sit many beats past
  // array start (e.g. past a hallucinated or non-rhythmic lead-in), and the
  // array's own opening intervals are exactly the ones least trustworthy then.
  const interval0 = openingInterval(beats.slice(anchorIdx));

  // The count-off is at least `countOffBars` bars, but extends further when the
  // anchor sits deeper into the file than that reaches — a long non-rhythmic
  // intro (SFX, noise) still plays in full underneath (the recording is never
  // cut), the metronome just keeps clicking at the anchor's tempo for as long
  // as it takes to reach it, landing beat one exactly when the count-off ends.
  const minCount = countOffBars * numerator;
  const barsToAnchor = beat1 > 0 ? Math.ceil(beat1 / (interval0 * numerator)) : 0;
  const countOffCount = Math.max(minCount, barsToAnchor * numerator);
  const firstClickSongTime = beat1 - countOffCount * interval0;

  const clicks = [];
  // Count-off: k = countOffCount .. 1 beats before beat 1; accent on each bar start.
  for (let k = countOffCount; k >= 1; k--) {
    clicks.push({
      songT: beat1 - k * interval0,
      accent: k % numerator === 0,
      countOff: true,
    });
  }
  // Song beats from the anchor onward: accent on it and every `numerator`
  // beats from it. Beats *before* the anchor are dropped here — inside a long
  // lead-in they're exactly the ones the anchor logic decided aren't reliably
  // rhythmic (or are a short pickup already fully covered by the extended
  // count-off above) — the recording still plays them in full, they just
  // aren't double-clicked.
  // A beat flagged `countIn` in the descriptor is a hand-placed count-in inside
  // the song (e.g. after a free break) — treat it like count-off so the guide
  // voice counts it.
  const songClicks = [];
  beats.forEach((b, i) => {
    if (i < anchorIdx) return;
    songClicks.push({ songT: b.t, accent: isAccentIdx(i), countOff: !!b.countIn });
  });
  if (meters) applyMeterAccents(songClicks, meters, baseNumerator);
  clicks.push(...songClicks);

  // Mid-song tempo changes get their own count-off in the new tempo, replacing
  // the old-tempo clicks that led into them (see applyTempoChangeCountOffs).
  const withCountOffs = opts.tempoChangeCountOff === false
    ? clicks
    : applyTempoChangeCountOffs(
        clicks, beats, descriptor.tempoSegments, numerator,
        { bars: opts.tempoChangeCountOffBars ?? 1 },
      );

  // silentBefore: drop every click before it. The song then starts right away
  // (no pre-roll) — the remaining clicks keep their song-timeline positions.
  const silentBefore = Number.isFinite(descriptor.silentBefore) && descriptor.silentBefore > 0
    ? descriptor.silentBefore : 0;
  const audible = silentBefore
    ? withCountOffs.filter(c => c.songT >= silentBefore - 1e-3)
    : withCountOffs;
  const firstT = silentBefore ? Math.max(0, firstClickSongTime) : firstClickSongTime;

  // Segue: the song flows straight into another one. Its last two bars become
  // the next song's count-in (in the next song's meter), and the next song's
  // beat one lands one beat after this song's last click.
  const segueN = Math.round(opts.segueNumerator) || 0;
  let segueBeatOne = null;
  if (segueN > 0 && audible.length >= 3) {
    const last = audible[audible.length - 1].songT;
    const beat = last - audible[audible.length - 2].songT;
    // A last click sitting at the very end of the recording is where the next
    // song's beat one belongs (the music has stopped) — it isn't clicked here.
    const dur = opts.songDuration;
    if (Number.isFinite(opts.segueBeatOne)) {
      // Exact spot is known (gapless playback): nothing clicks from half a
      // beat before it on — that's the next song's beat one.
      while (audible.length > 2 && audible[audible.length - 1].songT >= opts.segueBeatOne - beat / 2) audible.pop();
      segueBeatOne = opts.segueBeatOne;
    } else if (Number.isFinite(dur) && dur > 0 && last >= dur - beat / 2) {
      audible.pop();
      segueBeatOne = last;
    } else {
      segueBeatOne = last + beat;
    }
    const L = audible.length;
    const from = Math.max(0, L - 2 * segueN);
    for (let q = from; q < L; q++) {
      audible[q] = { ...audible[q], countOff: true, accent: (L - q) % segueN === 0 };
    }
  }

  const lastT = audible.length ? audible[audible.length - 1].songT : 0;
  const baseMeterFor = meters ? t => meterAt(meters, t, baseNumerator) : null;
  const meterFor = segueN > 0
    ? t => (t > lastT ? segueN : (baseMeterFor ? baseMeterFor(t) : numerator))
    : baseMeterFor;
  return {
    interval0,
    countOffCount,
    firstClickSongTime: firstT,
    songStartDelay: silentBefore ? Math.max(0, -firstT) : countOffCount * interval0,
    beatOne: beat1,
    segueBeatOne,
    clicks: applyCountVoice(audible, numerator, 7, meterFor),
  };
}

/**
 * Click schedule for a song entered from a segue: no count-off of its own
 * (the previous song counted it in), clicks start on its beat one.
 * `beatOne` (song seconds) is where that first click sits.
 */
export function buildSegueEntrySchedule(descriptor, opts = {}) {
  const s = buildClickSchedule(descriptor, { ...opts, countOffBars: 0 });
  const clicks = s.clicks
    .filter(c => c.songT >= s.beatOne - 1e-3)
    .map((c, i) => (i === 0 ? { ...c, countOff: false, voice: undefined } : c));
  return { ...s, countOffCount: 0, firstClickSongTime: s.beatOne, songStartDelay: 0, clicks };
}

/** Beats per bar a song opens in (meter at its beat one) — for a segue count-in. */
export function openingNumerator(descriptor, opts = {}) {
  const beats = descriptor.beats || [];
  const base = descriptor.numerator || deriveNumerator(beats.map(b => b.pos));
  const meters = normalizeMeters(descriptor.meters);
  if (!meters) return base;
  const s = buildClickSchedule(descriptor, opts);
  return meterAt(meters, s.beatOne, base);
}

/**
 * Re-accent song clicks by time signature (in place). Bars restart at each
 * meter change and on the first beat after a count-in run (a count-in always
 * lands on beat one). Count-in runs themselves are accented counting back from
 * their end, in the meter they count into.
 */
export function applyMeterAccents(clicks, meters, fallback = 4) {
  let n = meterAt(meters, clicks[0]?.songT ?? 0, fallback);
  let mi = meters.findIndex(m => m.t > (clicks[0]?.songT ?? 0) + 0.02);
  if (mi < 0) mi = meters.length;
  let k = 0;
  let i = 0;
  while (i < clicks.length) {
    const c = clicks[i];
    if (c.countOff) {
      let j = i;
      while (j < clicks.length && clicks[j].countOff) j++;
      const target = j < clicks.length ? clicks[j].songT : clicks[j - 1].songT + 1e-3;
      const rn = meterAt(meters, target, fallback);
      for (let q = i; q < j; q++) clicks[q].accent = (j - q) % rn === 0;
      k = 0; // the beat after a count-in is beat one
      i = j;
      continue;
    }
    while (mi < meters.length && meters[mi].t <= c.songT + 0.02) { n = meters[mi].n; k = 0; mi++; }
    c.accent = k % n === 0;
    k++;
    i++;
  }
  return clicks;
}

/**
 * Mark which count-off clicks the guide voice speaks, MultiTracks style:
 * over the last two bars of every count-off run it says "1 . 2 ." (half-time)
 * then "1 2 3 4" (every beat). Earlier bars of a long count-off stay clicks
 * only. A run shorter than two bars gets just the every-beat bar.
 *
 * A "run" is a stretch of consecutive clicks with `countOff: true` — the
 * opening count-off, a tempo-change count-off, or descriptor `countIn` beats.
 * Returns new click objects; voiced ones carry `voice: <number to say>`.
 * Numbers above `maxVoice` (no recording for them) are left silent.
 * In 3/4 (or 2/4) both bars are counted on every beat: "1 2 3 1 2 3".
 *
 * @param clicks     chronological [{songT, accent, countOff}]
 * @param numerator  beats per bar
 * @param meterFor   optional (songT) => beats per bar; a run is counted in the
 *                   meter at the click right after it (the bar it counts into)
 */
export function applyCountVoice(clicks, numerator, maxVoice = 7, meterFor = null) {
  const base = Math.max(1, Math.round(numerator) || 4);
  const out = clicks.map(c => ({ ...c }));
  let i = 0;
  while (i < out.length) {
    if (!out[i].countOff) { i++; continue; }
    let j = i;
    while (j < out.length && out[j].countOff) j++;
    const len = j - i; // run is out[i .. j-1]
    const target = j < out.length ? out[j].songT : out[j - 1].songT + 1e-3;
    const n = meterFor ? Math.max(1, Math.round(meterFor(target)) || base) : base;
    const halfBeat = Math.ceil(n / 2) + 1; // where "2" falls in the half-time bar
    // Every-beat bar: the last n clicks of the run (or fewer, aligned to the end).
    const lastBar = Math.min(n, len);
    for (let k = 0; k < lastBar; k++) {
      const num = n - lastBar + 1 + k;
      if (num <= maxVoice) out[j - lastBar + k].voice = num;
    }
    // Half-time bar: the n clicks before that, only if the run has them all.
    if (len >= 2 * n) {
      const start = j - 2 * n;
      if (n <= 3) {
        for (let k = 0; k < n; k++) if (k + 1 <= maxVoice) out[start + k].voice = k + 1;
      } else {
        out[start].voice = 1;
        if (halfBeat <= n && 2 <= maxVoice) out[start + halfBeat - 1].voice = 2;
      }
    }
    i = j;
  }
  return out;
}

/**
 * Insert subdivision clicks between consecutive schedule clicks, mirroring the
 * plain metronome's Subdivision setting (1 = off, 2 = eighths, 3 = triplets,
 * 4 = sixteenths). Added clicks carry `type` ('eighth' | 'subdivision') so the
 * scheduler can voice them like the metronome panel does; the final click is
 * subdivided using the previous gap.
 *
 * @param clicks       chronological [{songT, accent, countOff}]
 * @param subdivision  1..4
 */
export function applySubdivision(clicks, subdivision) {
  const n = Math.round(subdivision);
  if (!(n > 1) || clicks.length < 2) return clicks;
  const out = [];
  for (let i = 0; i < clicks.length; i++) {
    const ck = clicks[i];
    out.push(ck);
    const next = clicks[i + 1];
    const gap = next ? next.songT - ck.songT : ck.songT - clicks[i - 1].songT;
    if (!(gap > 0)) continue;
    for (let k = 1; k < n; k++) {
      out.push({
        songT: ck.songT + (gap * k) / n,
        accent: false,
        countOff: !!ck.countOff,
        type: (n === 4 && k === 2) ? 'eighth' : 'subdivision',
      });
    }
  }
  return out;
}

/**
 * MIDI beat clock: 24 ticks per beat, spread evenly between each beat-level
 * click and the next, so the receiving device follows every tempo change in the
 * map. Subdivision clicks (which carry a `type`) are ignored — the clock is
 * always quarter-note based on the map's own pulse, i.e. the BPM Stagehand shows.
 * The last beat reuses the previous gap.
 * @param clicks {songT:number, type?:string}[]  ascending
 * @returns number[]  tick times on the song timeline, ascending
 */
export function buildClockTicks(clicks, ppq = 24) {
  const beats = (clicks || []).filter(c => !c.type).map(c => c.songT);
  const ticks = [];
  for (let i = 0; i < beats.length; i++) {
    const gap = i + 1 < beats.length ? beats[i + 1] - beats[i] : (i > 0 ? beats[i] - beats[i - 1] : 0);
    if (!(gap > 0)) { if (beats.length === 1) ticks.push(beats[i]); continue; }
    for (let k = 0; k < ppq; k++) ticks.push(beats[i] + (gap * k) / ppq);
  }
  return ticks;
}
