// Thin shim over window.__TAURI__ — injected by Tauri when withGlobalTauri: true.
// Use this instead of @tauri-apps/api to avoid needing a bundler.
export const invoke = (...args) => window.__TAURI__.core.invoke(...args);
export const listen = (...args) => window.__TAURI__.event.listen(...args);

// Convert a native filesystem path to a URL the webview can fetch via the
// Tauri asset protocol (http://asset.localhost/... on Windows/Linux,
// https://asset.localhost/... on macOS).
export function convertFileSrc(filePath, protocol = 'asset') {
  return window.__TAURI__.core.convertFileSrc(filePath, protocol);
}

let _cachePath = null;
let _libraryPath = null;

async function writeFile(path, arrayBuffer) {
  await window.__TAURI__.core.invoke(
    'plugin:fs|write_file',
    new Uint8Array(arrayBuffer),
    { headers: { path: encodeURIComponent(path), options: 'null' } }
  );
}

/** Write ArrayBuffer to a temp file in AppCache. Used for legacy fallback only. */
export async function writeAudioTemp(arrayBuffer) {
  if (!_cachePath) {
    const dir = await window.__TAURI__.path.appCacheDir();
    _cachePath = dir.endsWith('/') || dir.endsWith('\\') ? dir : dir + '/';
  }
  const name = `audio_${Date.now()}_${Math.random().toString(36).slice(2)}.bin`;
  const path = _cachePath + name;
  await writeFile(path, arrayBuffer);
  return path;
}

/** Return the permanent library directory path (cached). */
export async function getLibraryDir() {
  if (!_libraryPath) {
    _libraryPath = await invoke('library_get_dir');
  }
  return _libraryPath;
}

/** Return all audio files in the library directory. */
export async function scanLibraryDir() {
  return invoke('library_scan');
}

/** Write audio bytes to the permanent library directory. Returns the file path. */
export async function writeAudioFile(trackId, ext, arrayBuffer) {
  const dir = await getLibraryDir();
  const sep = dir.endsWith('/') || dir.endsWith('\\') ? '' : '/';
  const path = `${dir}${sep}${trackId}.${ext.toLowerCase()}`;
  await writeFile(path, arrayBuffer);
  return path;
}

// ─── Webview error log ───────────────────────────────────────
// Uncaught errors, rejected promises and console.error/warn are copied to the
// app's log file (Rust `log_js`), so problems in the release build leave a
// trail. Repeats of the same message are sent at most once a minute.
(function forwardWebviewErrors() {
  if (!window.__TAURI__?.core || window.__stagehandLogHooked) return;
  window.__stagehandLogHooked = true;
  const lastSent = new Map();
  const send = (level, parts) => {
    let msg;
    try {
      msg = parts.map(p => p instanceof Error ? `${p.name}: ${p.message}\n${p.stack || ''}`
        : typeof p === 'string' ? p : JSON.stringify(p)).join(' ');
    } catch { msg = String(parts[0]); }
    const now = Date.now();
    if (now - (lastSent.get(msg) || 0) < 60_000) return;
    lastSent.set(msg, now);
    if (lastSent.size > 200) lastSent.clear();
    window.__TAURI__.core.invoke('log_js', { level, message: msg }).catch(() => {});
  };
  for (const level of ['error', 'warn']) {
    const orig = console[level].bind(console);
    console[level] = (...args) => { orig(...args); send(level, args); };
  }
  window.addEventListener('error', e => send('error', [e.error || `${e.message} @ ${e.filename}:${e.lineno}`]));
  window.addEventListener('unhandledrejection', e => send('error', ['Unhandled rejection:', e.reason]));
})();
