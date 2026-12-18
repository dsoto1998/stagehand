use std::sync::Arc;
use tauri::{Emitter, State};
use parking_lot::Mutex;
use serde::Serialize;
use cpal::traits::{DeviceTrait, HostTrait};
use crate::audio::{AudioEngine, LoadResult, PrefetchEntry, QueuedTrack, decode_to_samples, compute_peaks};
use crate::vst_host::{VstHost, VstPluginInfo, VstChainEntry};
use crate::live_input::{LiveInputEngine, LiveInputConfig, LiveInputStatus, InputDeviceInfo, enumerate_input_devices};
use crate::click_track::{ClickJobQueue, JobStatus};

pub struct EngineState(pub Mutex<AudioEngine>);

pub struct LiveInputState(pub Arc<Mutex<LiveInputEngine>>);

pub struct ClickTrackState(pub ClickJobQueue);
pub struct StemsState(pub crate::stems::StemJobQueue);

// ─── Library ─────────────────────────────────────────────────────────────────

#[derive(Serialize)]
pub struct LibraryFileEntry {
    pub id: String,
    pub name: String,
    pub path: String,
    pub ext: String,
    pub size: u64,
}

#[tauri::command]
pub async fn library_get_dir(app: tauri::AppHandle) -> Result<String, String> {
    use tauri::Manager;
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(data_dir.join("library").to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn library_scan(app: tauri::AppHandle) -> Result<Vec<LibraryFileEntry>, String> {
    use tauri::Manager;
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let lib_dir = data_dir.join("library");
    if !lib_dir.exists() {
        return Ok(vec![]);
    }
    let supported = ["flac", "wav", "mp3", "ogg", "opus", "aiff", "aif"];
    let mut results = vec![];
    let entries = std::fs::read_dir(&lib_dir).map_err(|e| e.to_string())?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() { continue; }
        let ext = path.extension().unwrap_or_default().to_string_lossy().to_lowercase();
        if !supported.contains(&ext.as_str()) { continue; }
        let stem = path.file_stem().unwrap_or_default().to_string_lossy().into_owned();
        let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
        results.push(LibraryFileEntry {
            id: stem,
            name,
            path: path.to_string_lossy().into_owned(),
            ext: ext.to_uppercase(),
            size,
        });
    }
    Ok(results)
}

// ─── Load ────────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn audio_load_file(
    state: State<'_, EngineState>,
    path: String,
    track_id: Option<String>,
    cached_peaks: Option<Vec<f32>>,
    cached_duration: Option<f64>,
    cached_sample_rate: Option<u32>,
    keep_file: Option<bool>,
) -> Result<LoadResult, String> {
    let t0 = std::time::Instant::now();

    // Check prefetch cache before reading the file
    if let Some(ref tid) = track_id {
        let prefetch_arc = state.0.lock().prefetch.clone();
        let hit = prefetch_arc.lock().get(tid);
        if let Some(entry) = hit {
            let result = state.0.lock().apply_prefetch_entry(&entry);
            log::info!("[stagehand] audio_load_file: prefetch HIT for {} ({:.0}ms)", tid, t0.elapsed().as_millis());
            return Ok(result);
        } else {
            log::info!("[stagehand] audio_load_file: prefetch MISS for {} — decoding from file", tid);
        }
    }

    if path.is_empty() {
        return Err("prefetch_miss".into()); // no file and no cache hit
    }
    let bytes = std::fs::read(&path)
        .map_err(|e| format!("Read audio file failed: {e}"))?;
    if !keep_file.unwrap_or(false) {
        let _ = std::fs::remove_file(&path);
    }
    let result = match (cached_peaks, cached_duration, cached_sample_rate) {
        (Some(peaks), Some(duration), Some(sample_rate)) => {
            state.0.lock().load_cached(bytes, peaks, duration, sample_rate, track_id)
        }
        _ => state.0.lock().load(bytes, track_id),
    };
    log::info!("[stagehand] audio_load_file: decoded in {:.0}ms", t0.elapsed().as_millis());
    result
}

/// Returns true if the prefetch cache holds a decoded entry for this track_id.
#[tauri::command]
pub async fn audio_check_prefetch(
    state: State<'_, EngineState>,
    track_id: String,
) -> Result<bool, String> {
    let prefetch_arc = state.0.lock().prefetch.clone();
    let hit = prefetch_arc.lock().contains(&track_id);
    Ok(hit)
}

/// Decode a track in the background so it's ready when the user hits next/prev.
/// Returns immediately — decode runs on an OS thread so the async runtime stays free.
#[tauri::command]
pub async fn audio_prefetch(
    state: State<'_, EngineState>,
    path: String,
    track_id: String,
    cached_peaks: Option<Vec<f32>>,
    cached_duration: Option<f64>,
    keep_file: Option<bool>,
) -> Result<(), String> {
    // Grab prefetch Arc now (brief lock) — OS thread uses it directly
    let prefetch_arc = state.0.lock().prefetch.clone();
    let keep = keep_file.unwrap_or(false);

    std::thread::spawn(move || {
        let t0 = std::time::Instant::now();
        {
            let mut cache = prefetch_arc.lock();
            // get() (not contains()) so an already-cached "next track" is
            // refreshed to most-recently-used and survives until it's played.
            if cache.get(&track_id).is_some() || !cache.begin_decode(&track_id) {
                drop(cache);
                if !keep { let _ = std::fs::remove_file(&path); }
                return; // cached or already decoding — nothing to do
            }
        }
        struct Release(Arc<Mutex<crate::audio::DecodeCache>>, String);
        impl Drop for Release { fn drop(&mut self) { self.0.lock().end_decode(&self.1); } }
        let _release = Release(prefetch_arc.clone(), track_id.clone());
        let bytes = match std::fs::read(&path) {
            Ok(b) => b,
            Err(e) => { log::warn!("[stagehand] audio_prefetch: read failed: {e}"); return; }
        };
        if !keep {
            let _ = std::fs::remove_file(&path);
        }
        log::info!("[stagehand] audio_prefetch: start decode for {}", track_id);

        let raw_bytes = bytes.clone();
        let (samples, channels, sample_rate) = match decode_to_samples(bytes) {
            Ok(r) => r,
            Err(e) => { log::warn!("[stagehand] audio_prefetch: decode failed: {e}"); return; }
        };
        if channels == 0 || sample_rate == 0 {
            log::warn!("[stagehand] audio_prefetch: bad codec params (ch={channels}, sr={sample_rate})");
            return;
        }
        let total_frames = samples.len() / channels as usize;
        let duration = cached_duration.unwrap_or(total_frames as f64 / sample_rate as f64);
        let peaks = match cached_peaks {
            Some(p) => p,
            None => compute_peaks(&samples, channels as usize, 600),
        };
        prefetch_arc.lock().insert(Arc::new(PrefetchEntry::new(
            track_id.clone(), raw_bytes, samples, channels, sample_rate, peaks, duration,
        )));
        log::info!("[stagehand] audio_prefetch: {} ready in {:.0}ms", track_id, t0.elapsed().as_millis());
    });

    Ok(()) // returns immediately — decode continues on OS thread
}

/// Forget a track's decoded audio — call when its file is replaced, relocated or deleted.
#[tauri::command]
pub async fn audio_cache_invalidate(
    state: State<'_, EngineState>,
    track_id: String,
) -> Result<(), String> {
    let prefetch_arc = state.0.lock().prefetch.clone();
    prefetch_arc.lock().remove(&track_id);
    Ok(())
}

#[tauri::command]
pub async fn audio_load(
    state: State<'_, EngineState>,
    audio_bytes: Vec<u8>,
    track_id: String,
) -> Result<LoadResult, String> {
    state.0.lock().load(audio_bytes, Some(track_id))
}

// ─── Playback ────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn audio_play(
    state: State<'_, EngineState>,
    offset_secs: f64,
    semitones: i32,
    cents: f64,
    speed: f64,
    volume: f32,
    loop_enabled: bool,
    loop_start: f64,
    loop_end: f64,
) -> Result<(), String> {
    log::info!("[stagehand] audio_play: offset={offset_secs:.2}s semitones={semitones} speed={speed} volume={volume}");
    let mut waited_ms = 0u32;
    loop {
        let result = {
            let engine = state.0.lock();
            engine.set_loop(loop_enabled, loop_start, loop_end);
            engine.play_with_params(offset_secs, semitones, cents, speed, volume)
        }; // engine lock released before any sleep
        match result {
            Ok(()) => {
                log::info!("[stagehand] audio_play: started");
                return Ok(());
            }
            Err(ref e) if e == "decode_pending" => {
                if waited_ms >= 8000 {
                    log::warn!("[stagehand] audio_play: decode timeout after {waited_ms}ms");
                    return Err("Audio decode timeout (format may not be supported)".into());
                }
                tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
                waited_ms += 100;
            }
            Err(e) => {
                log::warn!("[stagehand] audio_play failed: {e}");
                return Err(e);
            }
        }
    }
}

#[tauri::command]
pub async fn audio_pause(
    state: State<'_, EngineState>,
) -> Result<f64, String> {
    Ok(state.0.lock().pause())
}

#[tauri::command]
pub async fn audio_resume(
    state: State<'_, EngineState>,
) -> Result<(), String> {
    state.0.lock().resume();
    Ok(())
}

#[tauri::command]
pub async fn audio_stop(
    state: State<'_, EngineState>,
) -> Result<(), String> {
    state.0.lock().stop();
    Ok(())
}

#[tauri::command]
pub async fn audio_set_volume(
    state: State<'_, EngineState>,
    volume: f32,
) -> Result<(), String> {
    state.0.lock().set_volume(volume);
    Ok(())
}

/// Loudness-normalisation gain for the playing song (linear, 1.0 = off).
#[tauri::command]
pub async fn audio_set_track_gain(state: State<'_, EngineState>, gain: f32) -> Result<(), String> {
    state.0.lock().set_track_gain(gain);
    Ok(())
}

#[derive(serde::Serialize)]
pub struct LoudnessInfo {
    /// Integrated loudness (LUFS); None for a silent file.
    pub lufs: Option<f64>,
    /// Sample peak (linear, 1.0 = full scale).
    pub peak: f32,
}

/// Decode a file and measure its integrated loudness + sample peak (off the
/// async runtime; a few hundred ms to ~2 s per song).
#[tauri::command]
pub async fn audio_measure_loudness(path: String) -> Result<LoudnessInfo, String> {
    tokio::task::spawn_blocking(move || {
        let a = crate::audio::decode_file_audio(&path)?;
        Ok(LoudnessInfo {
            lufs: crate::loudness::integrated_lufs(&a.samples, a.channels as usize, a.sample_rate),
            peak: crate::loudness::sample_peak(&a.samples),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

// ─── Seek / pitch / speed ────────────────────────────────────────────────────

#[tauri::command]
pub async fn audio_seek(
    state: State<'_, EngineState>,
    offset_secs: f64,
    semitones: i32,
    cents: f64,
    speed: f64,
    volume: f32,
    loop_enabled: bool,
    loop_start: f64,
    loop_end: f64,
) -> Result<(), String> {
    let mut waited_ms = 0u32;
    loop {
        let result = {
            let engine = state.0.lock();
            engine.set_loop(loop_enabled, loop_start, loop_end);
            engine.seek(offset_secs, semitones, cents, speed, volume)
        };
        match result {
            Ok(()) => return Ok(()),
            Err(ref e) if e == "decode_pending" => {
                if waited_ms >= 8000 {
                    return Err("Audio decode timeout (format may not be supported)".into());
                }
                tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
                waited_ms += 100;
            }
            Err(e) => return Err(e),
        }
    }
}

#[tauri::command]
pub async fn audio_set_semitones(
    state: State<'_, EngineState>,
    semitones: i32,
    cents: f64,
    speed: f64,
    volume: f32,
    loop_enabled: bool,
    loop_start: f64,
    loop_end: f64,
) -> Result<(), String> {
    let engine = state.0.lock();
    engine.set_loop(loop_enabled, loop_start, loop_end);
    engine.set_semitones(semitones, cents, speed, volume)
}

#[tauri::command]
pub async fn audio_set_speed(
    state: State<'_, EngineState>,
    speed: f64,
    semitones: i32,
    cents: f64,
    volume: f32,
    loop_enabled: bool,
    loop_start: f64,
    loop_end: f64,
) -> Result<(), String> {
    let engine = state.0.lock();
    engine.set_loop(loop_enabled, loop_start, loop_end);
    engine.set_speed(speed, semitones, cents, volume)
}

#[tauri::command]
pub async fn audio_set_loop(
    state: State<'_, EngineState>,
    enabled: bool,
    loop_start: f64,
    loop_end: f64,
) -> Result<(), String> {
    state.0.lock().set_loop(enabled, loop_start, loop_end);
    Ok(())
}

// ─── Device picker ───────────────────────────────────────────────────────────

#[derive(Serialize)]
pub struct AudioDevice {
    pub name: String,
    pub is_asio: bool,
    pub is_default: bool,
    pub latency_hint: String,
}

#[tauri::command]
pub async fn audio_get_devices() -> Result<Vec<AudioDevice>, String> {
    // spawn_blocking: ASIO COM init is not safe on tokio async threads (same
    // reason as live_input_get_input_devices). Enumerating directly here also
    // froze the whole app when the settings panel was opened during playback:
    // querying an ASIO driver that is already open for output blocks, and on an
    // async runtime thread that stalls everything behind it.
    // `?` unwraps the JoinError layer spawn_blocking adds; the inner Result is
    // the enumeration's own.
    tokio::task::spawn_blocking(enumerate_output_devices)
        .await
        .map_err(|e| e.to_string())?
}

fn enumerate_output_devices() -> Result<Vec<AudioDevice>, String> {
    let mut devices = Vec::new();

    // WASAPI devices via default host
    let host = cpal::default_host();
    let default_name = host
        .default_output_device()
        .and_then(|d| d.name().ok())
        .unwrap_or_default();

    if !default_name.is_empty() {
        devices.push(AudioDevice {
            name: default_name.clone(),
            is_asio: false,
            is_default: true,
            latency_hint: "~10ms".to_string(),
        });
    }
    if let Ok(all) = host.output_devices() {
        for d in all {
            if let Ok(name) = d.name() {
                if name != default_name {
                    devices.push(AudioDevice {
                        name,
                        is_asio: false,
                        is_default: false,
                        latency_hint: "~10ms".to_string(),
                    });
                }
            }
        }
    }

    // ASIO devices — Windows only, prepended to front of list
    #[cfg(target_os = "windows")]
    if let Ok(asio_host) = cpal::host_from_id(cpal::HostId::Asio) {
        if let Ok(asio_devs) = asio_host.output_devices() {
            let mut asio_list: Vec<AudioDevice> = asio_devs
                .filter_map(|d| {
                    d.name().ok().map(|name| AudioDevice {
                        name,
                        is_asio: true,
                        is_default: false,
                        latency_hint: "~1ms".to_string(),
                    })
                })
                .collect();
            asio_list.append(&mut devices);
            devices = asio_list;
        }
    }

    Ok(devices)
}

#[tauri::command]
pub async fn audio_set_device(
    state: State<'_, EngineState>,
    device_name: String,
    is_asio: bool,
) -> Result<(), String> {
    state.0.lock().set_output_device(&device_name, is_asio)
}

#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
    open::that(url).map_err(|e| e.to_string())
}

// ─── File dialog / path utilities ────────────────────────────────────────────

#[tauri::command]
pub async fn open_audio_files_dialog() -> Result<Vec<String>, String> {
    let handle = rfd::AsyncFileDialog::new()
        .set_title("Import Audio Files")
        .add_filter("Audio", &["wav", "mp3", "flac", "ogg", "opus", "aiff", "aif"])
        .pick_files()
        .await;
    Ok(handle
        .unwrap_or_default()
        .into_iter()
        .map(|f| f.path().to_string_lossy().into_owned())
        .collect())
}

#[tauri::command]
pub async fn library_check_paths(paths: Vec<String>) -> Result<Vec<bool>, String> {
    Ok(paths.iter().map(|p| std::path::Path::new(p).exists()).collect())
}

#[tauri::command]
pub async fn open_vst_dialog() -> Result<Option<String>, String> {
    let common_vst3 = std::path::PathBuf::from("C:\\Program Files\\Common Files\\VST3");
    let mut dlg = rfd::AsyncFileDialog::new()
        .set_title("Load VST3 Plugin")
        .add_filter("VST3 Plugin", &["vst3"]);
    if common_vst3.exists() {
        dlg = dlg.set_directory(common_vst3);
    }
    Ok(dlg.pick_file().await.map(|f| f.path().to_string_lossy().into_owned()))
}

// ─── VST3 commands ───────────────────────────────────────────────────────────
//
// Chain model: AudioEngine holds Arc<Mutex<Vec<VstHost>>>.
// vst_load appends (index=None) or replaces (index=Some(i)).
// All per-plugin commands take an index into the chain.

#[tauri::command]
pub async fn vst_scan(path: String) -> Result<Vec<VstPluginInfo>, String> {
    Ok(VstHost::scan(&path))
}

#[tauri::command]
pub async fn vst_get_chain(state: State<'_, EngineState>) -> Result<Vec<VstChainEntry>, String> {
    let chain = state.0.lock().vst_chain.clone();
    let guard = chain.lock();
    let entries = guard.iter().enumerate().map(|(i, h)| VstChainEntry {
        index: i,
        name: h.name().to_string(),
        path: h.path().to_string(),
        bypassed: h.bypassed,
        gui_open: h.is_gui_open(),
        latency_samples: h.latency_samples,
    }).collect();
    Ok(entries)
}

#[tauri::command]
pub async fn vst_load(
    app: tauri::AppHandle,
    state: State<'_, EngineState>,
    path: String,
    sample_rate: Option<f64>,
    index: Option<usize>,
) -> Result<usize, String> {
    let sr = sample_rate.unwrap_or(44100.0);
    let (chain, parked) = { let g = state.0.lock(); (g.vst_chain.clone(), g.vst_parked.clone()) };

    // Revive a parked instance for this path if one exists (keeps the plugin's
    // graphics engine bound to a live worker thread — required for Plugin Alliance
    // plugins like Lindell 80 that deadlock on a fresh reload). Otherwise load anew.
    let revived = {
        let mut p = parked.lock();
        p.iter().position(|h| h.path() == path).map(|pos| p.remove(pos))
    };
    let host = match revived {
        Some(mut h) => {
            h.set_bypass(false);
            // Pool may hold a host configured at a different SR than the current
            // stream — reconfigure before it re-enters the chain, or all its
            // time-based DSP runs at the wrong rate.
            h.ensure_sample_rate(sr)?;
            h
        }
        None => {
            let path2 = path.clone();
            tokio::task::spawn_blocking(move || VstHost::spawn_and_load(&path2, sr))
                .await
                .map_err(|e| e.to_string())??
        }
    };
    let latency = host.latency_samples;

    // Replacing an existing slot parks the old host (never drop a host mid-session —
    // its engine may be a process-global singleton). Capture any displaced host first.
    let mut displaced: Option<VstHost> = None;
    let actual_index = {
        let mut guard = chain.lock();
        match index {
            None => { guard.push(host); guard.len() - 1 }
            Some(i) if i < guard.len() => { displaced = Some(std::mem::replace(&mut guard[i], host)); i }
            Some(_) => { guard.push(host); guard.len() - 1 }
        }
    };
    if let Some(d) = displaced {
        // Close its editor before parking — otherwise the window stays open and
        // interactive for a plugin that's no longer in the chain.
        if let Some(rx) = d.request_close_gui() {
            tokio::task::spawn_blocking(move || { let _ = rx.recv(); }).await.ok();
        }
        parked.lock().push(d);
    }

    let latency_ms = (latency as f64 / sr) * 1000.0;
    let _ = app.emit("vst_latency", serde_json::json!({
        "index": actual_index,
        "latency_samples": latency,
        "latency_ms": latency_ms,
    }));
    Ok(actual_index)
}

/// Remove plugin at chain index. JS must call vst_close_gui first if GUI is open.
#[tauri::command]
pub async fn vst_unload(
    state: State<'_, EngineState>,
    index: usize,
) -> Result<(), String> {
    let (chain, parked) = { let g = state.0.lock(); (g.vst_chain.clone(), g.vst_parked.clone()) };
    // Remove under the lock; close its GUI and PARK it (keep worker + DLL alive) so a
    // later reload of the same path reuses it instead of deadlocking on a fresh load.
    let removed = {
        let mut guard = chain.lock();
        if index >= guard.len() {
            return Err(format!("No plugin at index {index}"));
        }
        guard.remove(index)
    };
    if let Some(rx) = removed.request_close_gui() {
        tokio::task::spawn_blocking(move || { let _ = rx.recv(); }).await.ok();
    }
    parked.lock().push(removed);
    Ok(())
}

/// Move plugin from one position to another (drag-to-reorder).
#[tauri::command]
pub async fn vst_move(
    state: State<'_, EngineState>,
    from: usize,
    to: usize,
) -> Result<(), String> {
    let chain = state.0.lock().vst_chain.clone();
    let mut guard = chain.lock();
    if from >= guard.len() || to >= guard.len() {
        return Err("Plugin index out of range".into());
    }
    if from != to {
        let plugin = guard.remove(from);
        guard.insert(to, plugin);
    }
    Ok(())
}

#[tauri::command]
pub async fn vst_process_test(
    state: State<'_, EngineState>,
    index: Option<usize>,
) -> Result<(), String> {
    let chain = state.0.lock().vst_chain.clone();
    let mut guard = chain.lock();
    if let Some(i) = index {
        guard.get_mut(i).ok_or(format!("No plugin at index {i}"))?.process_test()
    } else {
        for host in guard.iter_mut() { host.process_test()?; }
        Ok(())
    }
}

#[tauri::command]
pub async fn vst_get_latency(
    state: State<'_, EngineState>,
    index: usize,
) -> Result<u32, String> {
    let chain = state.0.lock().vst_chain.clone();
    let guard = chain.lock();
    Ok(guard.get(index).ok_or(format!("No plugin at index {index}"))?.get_latency())
}

#[tauri::command]
pub async fn vst_bypass(
    state: State<'_, EngineState>,
    index: usize,
    bypassed: bool,
) -> Result<(), String> {
    let chain = state.0.lock().vst_chain.clone();
    let mut guard = chain.lock();
    guard.get_mut(index).ok_or(format!("No plugin at index {index}"))?.set_bypass(bypassed);
    Ok(())
}

#[tauri::command]
pub async fn vst_global_bypass(
    state: State<'_, EngineState>,
    bypassed: bool,
) -> Result<(), String> {
    let chain = state.0.lock().vst_chain.clone();
    for host in chain.lock().iter_mut() { host.set_bypass(bypassed); }
    Ok(())
}

/// Open the plugin editor on its persistent UI worker thread (the thread that
/// loaded it). Sends OpenGui to the worker, then waits for the attach result
/// WITHOUT holding the chain lock (so the audio thread is never blocked).
#[tauri::command]
pub async fn vst_open_gui(
    state: State<'_, EngineState>,
    index: usize,
) -> Result<(), String> {
    let chain = state.0.lock().vst_chain.clone();
    // Brief lock: ask the worker to open; get a reply receiver.
    let rx = {
        let guard = chain.lock();
        let host = guard.get(index).ok_or(format!("No plugin at index {index}"))?;
        host.request_open_gui()?
    };
    // Wait for the worker's attach result off the lock.
    tokio::task::spawn_blocking(move || {
        rx.recv().map_err(|_| "UI worker exited unexpectedly".to_string()).and_then(|r| r)
    }).await.map_err(|e| e.to_string())?
}

/// Ask the plugin's UI worker to close its editor window; wait for teardown.
#[tauri::command]
pub async fn vst_close_gui(
    state: State<'_, EngineState>,
    index: usize,
) -> Result<(), String> {
    let chain = state.0.lock().vst_chain.clone();
    let rx = {
        let guard = chain.lock();
        guard.get(index).and_then(|h| h.request_close_gui())
    };
    if let Some(rx) = rx {
        tokio::task::spawn_blocking(move || { let _ = rx.recv(); })
            .await.map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Close all open plugin GUIs (e.g. before unloading the whole chain).
#[tauri::command]
pub async fn vst_close_all_guis(
    state: State<'_, EngineState>,
) -> Result<(), String> {
    let chain = state.0.lock().vst_chain.clone();
    // Collect close receivers under a brief lock, then wait off the lock.
    let receivers: Vec<_> = {
        let guard = chain.lock();
        guard.iter().filter_map(|h| h.request_close_gui()).collect()
    };
    tokio::task::spawn_blocking(move || {
        for rx in receivers { let _ = rx.recv(); }
    }).await.map_err(|e| e.to_string())
}

/// Unload all plugins in the chain at once. JS must close all GUIs first.
#[tauri::command]
pub async fn vst_unload_all(state: State<'_, EngineState>) -> Result<(), String> {
    let (chain, parked) = { let g = state.0.lock(); (g.vst_chain.clone(), g.vst_parked.clone()) };
    // Drain under the lock; close GUIs and PARK the hosts (keep workers + DLLs alive).
    let drained: Vec<VstHost> = { let mut guard = chain.lock(); guard.drain(..).collect() };
    let receivers: Vec<_> = drained.iter().filter_map(|h| h.request_close_gui()).collect();
    tokio::task::spawn_blocking(move || { for rx in receivers { let _ = rx.recv(); } })
        .await.map_err(|e| e.to_string())?;
    parked.lock().extend(drained);
    Ok(())
}

// ─── Live input commands ─────────────────────────────────────────────────────

#[tauri::command]
pub async fn live_input_get_input_devices() -> Result<Vec<InputDeviceInfo>, String> {
    // spawn_blocking: ASIO COM init is not safe on tokio async threads.
    tokio::task::spawn_blocking(enumerate_input_devices)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn live_input_start(
    state: State<'_, LiveInputState>,
    config: LiveInputConfig,
) -> Result<(), String> {
    // spawn_blocking: find_device + stream creation call into ASIO COM, which
    // requires an STA thread. Tokio pool threads are MTA and will fail to find
    // ASIO devices.
    let engine = Arc::clone(&state.0);
    tokio::task::spawn_blocking(move || engine.lock().start(config))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn live_input_stop(state: State<'_, LiveInputState>) -> Result<(), String> {
    // spawn_blocking: dropping ASIO streams calls COM cleanup; same STA requirement.
    let engine = Arc::clone(&state.0);
    tokio::task::spawn_blocking(move || engine.lock().stop())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn live_input_set_input_gain(
    state: State<'_, LiveInputState>,
    gain: f32,
) -> Result<(), String> {
    state.0.lock().set_input_gain(gain);
    Ok(())
}

#[tauri::command]
pub async fn live_input_set_output_gain(
    state: State<'_, LiveInputState>,
    gain: f32,
) -> Result<(), String> {
    state.0.lock().set_output_gain(gain);
    Ok(())
}

#[tauri::command]
pub async fn live_input_set_mute(
    state: State<'_, LiveInputState>,
    muted: bool,
) -> Result<(), String> {
    state.0.lock().set_mute(muted);
    Ok(())
}

#[tauri::command]
pub async fn live_input_status(
    state: State<'_, LiveInputState>,
) -> Result<LiveInputStatus, String> {
    Ok(state.0.lock().status())
}

// ─── Click track ─────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn clicktrack_enqueue(
    state: State<'_, ClickTrackState>,
    track_id: String,
    path: String,
) -> Result<(), String> {
    state.0.enqueue(track_id, path)
}

#[tauri::command]
pub async fn clicktrack_status(
    state: State<'_, ClickTrackState>,
) -> Result<Vec<JobStatus>, String> {
    Ok(state.0.status())
}

#[tauri::command]
pub async fn clicktrack_cancel(
    state: State<'_, ClickTrackState>,
    track_id: String,
) -> Result<(), String> {
    state.0.cancel(track_id);
    Ok(())
}

/// Read the on-disk beat-grid descriptor for a track (written by the sidecar).
#[tauri::command]
pub async fn clicktrack_get(
    app: tauri::AppHandle,
    track_id: String,
) -> Result<serde_json::Value, String> {
    use tauri::Manager;
    let path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("clicktracks")
        .join(format!("{track_id}.json"));
    let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

// ─── Guitar stems ────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn stems_enqueue(
    state: State<'_, StemsState>,
    track_id: String,
    path: String,
) -> Result<(), String> {
    state.0.enqueue(track_id, path)
}

#[tauri::command]
pub async fn stems_status(
    state: State<'_, StemsState>,
) -> Result<Vec<crate::stems::StemJobStatus>, String> {
    Ok(state.0.status())
}

#[tauri::command]
pub async fn stems_cancel(state: State<'_, StemsState>, track_id: String) -> Result<(), String> {
    state.0.cancel(track_id);
    Ok(())
}

/// Stem sets already on disk (finished `<id>/{rest,guitar}.flac`), so the app can adopt
/// ones made outside the queue (e.g. a batch run) the next time it starts.
#[tauri::command]
pub async fn stems_list(app: tauri::AppHandle) -> Result<Vec<serde_json::Value>, String> {
    let root = crate::stems::stems_root(&app)?;
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(&root) else { return Ok(out) };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if name.ends_with(".tmp") || name.ends_with(".old") { continue; }
        let (rest, guitar) = (e.path().join("rest.flac"), e.path().join("guitar.flac"));
        if rest.exists() && guitar.exists() {
            out.push(serde_json::json!({
                "track_id": name,
                "rest": rest.to_string_lossy(),
                "guitar": guitar.to_string_lossy(),
            }));
        }
    }
    Ok(out)
}

/// Delete a track's separated stems from disk (track removed or stems discarded).
#[tauri::command]
pub async fn stems_delete(app: tauri::AppHandle, track_id: String) -> Result<(), String> {
    // Track ids are "trk_<digits>_<alnum>"; refuse anything that could escape the stems dir.
    if track_id.is_empty() || !track_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return Err("invalid track id".into());
    }
    let dir = crate::stems::stems_root(&app)?.join(&track_id);
    if dir.exists() {
        std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// "<path>:<size>:<mtime>" - changes when a stem file is replaced (re-separation).
fn file_stamp(path: &str) -> String {
    let meta = std::fs::metadata(path).ok();
    let size = meta.as_ref().map_or(0, |m| m.len());
    let mtime = meta
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    format!("{path}:{size}:{mtime}")
}

/// Load a separated track: `rest` plays as the main source, `guitar` is mixed in
/// at the level set by `audio_set_guitar_level`. The most recent track's decode is
/// kept, so reloading it (replay, Perform pause/resume) skips both FLAC decodes.
#[tauri::command]
pub async fn audio_load_stems(
    state: State<'_, EngineState>,
    rest_path: String,
    guitar_path: String,
) -> Result<LoadResult, String> {
    let key = format!("{}|{}", file_stamp(&rest_path), file_stamp(&guitar_path));
    if let Some(result) = state.0.lock().apply_stems_if_cached(&key) {
        return Ok(result);
    }
    let prepared = tokio::task::spawn_blocking(move || -> Result<_, String> {
        AudioEngine::prepare_stems(
            crate::audio::decode_file_audio(&rest_path)?,
            crate::audio::decode_file_audio(&guitar_path)?,
        )
    })
    .await
    .map_err(|e| e.to_string())??;
    let engine = state.0.lock();
    engine.memo_stems(key, &prepared);
    Ok(engine.apply_stems(prepared))
}

/// Gapless segue: decode the next song (stems when given, else the prefetch cache
/// or the file) and append it behind the playing one so it starts on the next
/// sample. `track_id: None` just drops a queued song. Returns the playing song's
/// exact length in seconds (where the next song begins on its timeline).
#[tauri::command]
pub async fn audio_queue_next(
    state: State<'_, EngineState>,
    track_id: Option<String>,
    path: Option<String>,
    rest_path: Option<String>,
    guitar_path: Option<String>,
    guitar_level: Option<f32>,
    semitones: Option<i32>,
    cents: Option<f64>,
    speed: Option<f64>,
    gain: Option<f32>,
) -> Result<f64, String> {
    let Some(track_id) = track_id else {
        let engine = state.0.lock();
        engine.cancel_queued();
        return Ok(engine.current_track_seconds());
    };
    let cached = state.0.lock().prefetch.lock().get(&track_id);
    let next = if let (Some(rp), Some(gp)) = (rest_path, guitar_path) {
        let prepared = tokio::task::spawn_blocking(move || -> Result<_, String> {
            AudioEngine::prepare_stems(
                crate::audio::decode_file_audio(&rp)?,
                crate::audio::decode_file_audio(&gp)?,
            )
        })
        .await
        .map_err(|e| e.to_string())??;
        QueuedTrack {
            track_id,
            audio: prepared.rest,
            guitar: Some(prepared.guitar),
            raw: Arc::from(Vec::<u8>::new()),
            duration: prepared.duration,
            guitar_level,
            gain,
        }
    } else if let Some(entry) = cached {
        QueuedTrack {
            track_id,
            audio: Arc::clone(&entry.audio),
            guitar: None,
            raw: Arc::clone(&entry.raw_bytes),
            duration: entry.duration,
            guitar_level: None,
            gain,
        }
    } else {
        let p = path.ok_or("no path for next song")?;
        let audio = tokio::task::spawn_blocking(move || crate::audio::decode_file_audio(&p))
            .await
            .map_err(|e| e.to_string())??;
        let ch = audio.channels.max(1) as usize;
        let duration = (audio.samples.len() / ch) as f64 / audio.sample_rate.max(1) as f64;
        QueuedTrack {
            track_id,
            audio: Arc::new(audio),
            guitar: None,
            raw: Arc::from(Vec::<u8>::new()),
            duration,
            guitar_level: None,
            gain,
        }
    };
    state.0.lock().queue_next(next, semitones.unwrap_or(0), cents.unwrap_or(0.0), speed.unwrap_or(1.0))
}

/// Live guitar level for a separated track: 0.0 = guitar removed, 1.0 = original mix.
#[tauri::command]
pub async fn audio_set_guitar_level(
    state: State<'_, EngineState>,
    level: f32,
) -> Result<(), String> {
    state.0.lock().set_guitar_level(level);
    Ok(())
}

/// Webview errors (uncaught exceptions, rejected promises, console.error) go to
/// the app log file, so the release build's JS problems are visible after the fact.
#[tauri::command]
pub fn log_js(level: String, message: String) {
    let msg: String = message.chars().take(4000).collect();
    match level.as_str() {
        "error" => log::error!(target: "webview", "{msg}"),
        "warn" => log::warn!(target: "webview", "{msg}"),
        _ => log::info!(target: "webview", "{msg}"),
    }
}

// ─── MIDI Out ────────────────────────────────────────────────

use crate::midi_out::{MidiOut, MidiOutState};

/// Names of the MIDI output ports Windows currently offers.
#[tauri::command]
pub fn midi_out_list() -> Result<Vec<String>, String> {
    MidiOut::ports()
}

/// Open a MIDI output port by name ("" closes the current one).
#[tauri::command]
pub fn midi_out_open(state: State<'_, MidiOutState>, name: String) -> Result<(), String> {
    state.0.open(&name)
}

/// Start sending MIDI clock: `ticks` are song-timeline seconds (24 per beat),
/// `song_now` is the song time due at the moment of the call.
#[tauri::command]
pub fn midi_clock_start(state: State<'_, MidiOutState>, ticks: Vec<f64>, song_now: f64, transport: bool, send_start: bool) {
    state.0.start(ticks, song_now, transport, send_start);
}

/// Swap the tick list on the current mapping (segue, subdivision change).
#[tauri::command]
pub fn midi_clock_replace(state: State<'_, MidiOutState>, ticks: Vec<f64>) {
    state.0.replace(ticks);
}

/// Re-sync: `song_now` is the song time due right now.
#[tauri::command]
pub fn midi_clock_reanchor(state: State<'_, MidiOutState>, song_now: f64) {
    state.0.reanchor(song_now);
}

#[tauri::command]
pub fn midi_clock_stop(state: State<'_, MidiOutState>, send_stop: bool) {
    state.0.stop(send_stop);
}
