import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../renderer/js/tauri-api.js', () => ({ invoke: vi.fn(async () => undefined) }));
vi.mock('../renderer/js/library-manager.js', () => ({ saveMeta: vi.fn(async () => undefined) }));
const mem = new Map();
globalThis.localStorage = {
  getItem: k => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  clear: () => mem.clear(),
};
import { normGain, TARGET_LUFS, gainFor, isNormalizeOn, setNormalizeOn, initLoudness } from '../renderer/js/loudness.js';

describe('normGain', () => {
  it('turns a loud master down to the target', () => {
    // -8 LUFS -> -14 LUFS is -6 dB
    expect(normGain(-8, 1.0)).toBeCloseTo(Math.pow(10, -6 / 20), 6);
  });
  it('turns a quiet song up when its peak allows', () => {
    // -20 LUFS, peak 0.25: +6 dB wanted, 1/0.25 = 4x allowed
    expect(normGain(-20, 0.25)).toBeCloseTo(Math.pow(10, 6 / 20), 6);
  });
  it('never pushes the peak past full scale', () => {
    // +6 dB wanted, but peak 0.9 allows only 1/0.9
    expect(normGain(-20, 0.9)).toBeCloseTo(1 / 0.9, 6);
  });
  it('leaves silent or unmeasured songs alone', () => {
    expect(normGain(null, 0)).toBe(1);
    expect(normGain(NaN, 0.5)).toBe(1);
  });
  it('clamps extreme values', () => {
    expect(normGain(-80, 0.001)).toBe(4);
    expect(normGain(40, 1)).toBe(0.05);
  });
  it('uses -14 LUFS as the target', () => {
    expect(TARGET_LUFS).toBe(-14);
    expect(normGain(-14, 1)).toBeCloseTo(1, 9);
  });
});

describe('gainFor', () => {
  beforeEach(() => localStorage.clear());
  it('follows the saved measurement and the on/off setting', () => {
    initLoudness([{ id: 'a', loudness: { lufs: -8, peak: 1 } }]);
    expect(isNormalizeOn()).toBe(true);
    expect(gainFor('a')).toBeCloseTo(Math.pow(10, -6 / 20), 6);
    expect(gainFor('unknown')).toBe(1);
    setNormalizeOn(false);
    expect(gainFor('a')).toBe(1);
  });
});
