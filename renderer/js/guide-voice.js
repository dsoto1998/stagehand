// ─── GUIDE VOICE (count-off numbers) ─────────────────────────
//
// Loads spoken count numbers ("1".."7") from a folder on this PC and hands
// them to the metronome, which speaks them on count-off clicks (see
// click-utils.js applyCountVoice). The recordings are NOT shipped with the
// app — they're the user's own guide-cue library (e.g. a MultiTracks guide
// pack), read in place through the Tauri asset protocol.
//
// Expected layout (a MultiTracks-style guide pack):
//   <root>/<Language> Guides/Song Sections/<Prefix> - 1.wav … - 7.wav
// where <Prefix> is e.g. "English Female", "Spanish", "French". The folder
// can also be pointed straight at a "Song Sections" folder, or at a folder
// holding plain "1.wav" … "7.wav".

import { convertFileSrc } from './tauri-api.js';
import { getCtx } from './audio-engine.js';
import { Metronome } from './metronome.js';

export const VOICE_LANGUAGES = ['English', 'Spanish', 'French', 'Portugese'];
const PREFIXES = {
  English: ['English Female', 'English Male', 'English'],
  Spanish: ['Spanish', 'Spanish Female', 'Spanish Male'],
  French: ['French', 'French Female', 'French Male'],
  Portugese: ['Portugese', 'Portuguese', 'Portugese Female', 'Portuguese Female'],
};
const MAX_NUM = 7;

const ROOT_KEY = 'guideVoiceRoot';
const LANG_KEY = 'guideVoiceLang';

function join(...parts) {
  return parts.filter(Boolean).join('/').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
}

async function fetchBuffer(path) {
  try {
    const res = await fetch(convertFileSrc(path));
    if (!res.ok) return null;
    const ab = await res.arrayBuffer();
    if (!ab.byteLength) return null;
    return await getCtx().decodeAudioData(ab);
  } catch {
    return null;
  }
}

/** Default library root: the user's Music folder + "Click and Guide Samples". */
export async function defaultVoiceRoot() {
  try {
    const music = await window.__TAURI__.path.audioDir();
    return join(music, 'Click and Guide Samples');
  } catch {
    return '';
  }
}

export function getVoiceSettings() {
  return {
    root: localStorage.getItem(ROOT_KEY) || '',
    lang: VOICE_LANGUAGES.includes(localStorage.getItem(LANG_KEY)) ? localStorage.getItem(LANG_KEY) : 'English',
  };
}

export function setVoiceSettings({ root, lang }) {
  if (root !== undefined) localStorage.setItem(ROOT_KEY, root);
  if (lang !== undefined) localStorage.setItem(LANG_KEY, lang);
}

/**
 * Find and decode the number recordings, then install them on the metronome.
 * @returns {{ ok: boolean, count: number, folder: string }}
 */
export async function loadGuideVoice() {
  const { root: savedRoot, lang } = getVoiceSettings();
  const root = savedRoot || await defaultVoiceRoot();
  const folders = [join(root, `${lang} Guides`, 'Song Sections'), join(root, 'Song Sections'), root];
  const prefixes = [...(PREFIXES[lang] || [lang]), ''];

  for (const folder of folders) {
    for (const prefix of prefixes) {
      const name = n => (prefix ? `${prefix} - ${n}.wav` : `${n}.wav`);
      const one = await fetchBuffer(join(folder, name(1)));
      if (!one) continue;
      const bufs = { 1: one };
      for (let n = 2; n <= MAX_NUM; n++) {
        const b = await fetchBuffer(join(folder, name(n)));
        if (!b) break;
        bufs[n] = b;
      }
      Metronome.setVoiceBuffers(bufs);
      return { ok: true, count: Object.keys(bufs).length, folder };
    }
  }
  Metronome.setVoiceBuffers({});
  return { ok: false, count: 0, folder: root };
}
