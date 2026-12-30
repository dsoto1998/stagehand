import { describe, expect, it } from 'vitest';
import { performKey, sortPerformTracks } from '../renderer/js/ui-utils.js';

describe('performKey', () => {
  it('falls back to the Library key until a Perform key is set', () => {
    expect(performKey({ semitones: -2, cents: 10 })).toEqual({ semitones: -2, cents: 10 });
    expect(performKey({})).toEqual({ semitones: 0, cents: 0 });
  });
  it('uses the Perform key once set, including 0', () => {
    expect(performKey({ semitones: -2, cents: 10, performSemitones: 0, performCents: 0 })).toEqual({ semitones: 0, cents: 0 });
    expect(performKey({ semitones: 3, performSemitones: 1 })).toEqual({ semitones: 1, cents: 0 });
  });
});

const T = (name, artist, album, releaseDate, trackNumber, extra = {}) =>
  ({ id: name, name, artist, album, releaseDate, trackNumber, ...extra });

const muse = [
  T('Uprising', 'Muse', 'The Resistance', '2009-09-14', 1),
  T('Plug In Baby', 'Muse', 'Origin of Symmetry', '2001-06-18', 2),
  T('Hysteria', 'Muse', 'Absolution', '2003-09-15', 8),
  T('New Born', 'Muse', 'Origin of Symmetry', '2001-06-18', 1),
  T('Time Is Running Out', 'Muse', 'Absolution', '2003-09-15', 3),
  T('Resistance', 'Muse', 'The Resistance', '2009-09-14', 2),
];

describe('sortPerformTracks', () => {
  it('artist → albums oldest first → album track order', () => {
    const list = [...muse, T('Song 2', 'Blur', 'Blur', '1997', 2), T('Beetlebum', 'Blur', 'Blur', '1997', 1)];
    expect(sortPerformTracks(list, 'artist', 'asc').map(t => t.name)).toEqual([
      'Beetlebum', 'Song 2',
      'New Born', 'Plug In Baby', 'Time Is Running Out', 'Hysteria', 'Uprising', 'Resistance',
    ]);
  });
  it('descending artist flips artists only, albums stay oldest first', () => {
    const list = [...muse, T('Beetlebum', 'Blur', 'Blur', '1997', 1)];
    const names = sortPerformTracks(list, 'artist', 'desc').map(t => t.name);
    expect(names[0]).toBe('New Born');
    expect(names.at(-1)).toBe('Beetlebum');
  });
  it('album date comes from any track of the album (one undated track still groups)', () => {
    const list = [T('A2', 'X', 'Later', '2010', 2), T('A1', 'X', 'Later', '', 1), T('B1', 'X', 'Early', '2000', 1)];
    expect(sortPerformTracks(list, 'artist').map(t => t.name)).toEqual(['B1', 'A1', 'A2']);
  });
  it('undated albums and blank artists go last', () => {
    const list = [T('Loose', 'X', '', '', 0), T('Dated', 'X', 'Alb', '2001', 1), T('Nobody', '', '', '', 0)];
    expect(sortPerformTracks(list, 'artist').map(t => t.name)).toEqual(['Dated', 'Loose', 'Nobody']);
  });
  it('album sort: oldest first asc, newest first desc, track order inside', () => {
    expect(sortPerformTracks(muse, 'album', 'asc').map(t => t.name).slice(0, 2)).toEqual(['New Born', 'Plug In Baby']);
    expect(sortPerformTracks(muse, 'album', 'desc').map(t => t.name).slice(0, 2)).toEqual(['Uprising', 'Resistance']);
  });
  it('bpm uses the click-track tempo when present', () => {
    const list = [T('a', '', '', '', 0, { bpm: 200 }), T('b', '', '', '', 0, { clickTrack: { tempoBpm: 90 } }), T('c', '', '', '', 0, { bpm: 120 })];
    expect(sortPerformTracks(list, 'bpm').map(t => t.name)).toEqual(['b', 'c', 'a']);
    expect(sortPerformTracks(list, 'bpm', 'desc').map(t => t.name)).toEqual(['a', 'c', 'b']);
  });
  it('name sort and does not mutate input', () => {
    const copy = [...muse];
    expect(sortPerformTracks(muse, 'name').map(t => t.name)[0]).toBe('Hysteria');
    expect(muse).toEqual(copy);
  });
});
