//! Guitar-stem separation job queue.
//!
//! `Separate Stems` (renderer) → `stems_enqueue` → one background worker thread
//! that, per job:
//!   1. decodes the source track to a stereo WAV (`crate::audio::decode_to_samples`),
//!   2. runs the `stems` sidecar (Demucs htdemucs_6s) on it,
//!   3. leaves `<APPDATA>/stems/<trackId>/{rest,guitar}.flac` on disk and emits
//!      `stems_done` (or `stems_error`).
//!
//! Mirrors `click_track.rs` (same event/status shape, one job at a time) so the
//! Processing Queue panel can show both. Playback mixing lives in `audio.rs`.

use std::collections::{HashSet, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};

use crate::audio::decode_to_samples;
use crate::click_track::JobState;

#[derive(Clone, Serialize)]
pub struct StemJobStatus {
    pub track_id: String,
    pub state: JobState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

struct Job {
    track_id: String,
    src_path: String,
}

enum WorkerMsg {
    Run(Job),
}

pub struct StemJobQueue {
    app: AppHandle,
    tx: Sender<WorkerMsg>,
    statuses: Arc<Mutex<VecDeque<StemJobStatus>>>,
    /// Ids cancelled but not yet seen by the worker. Shared (not sent down the
    /// FIFO channel) so a cancel takes effect even when the job is already queued
    /// ahead of it, or running.
    cancelled: Arc<Mutex<HashSet<String>>>,
}

impl StemJobQueue {
    pub fn new(app: AppHandle) -> Self {
        let (tx, rx) = mpsc::channel::<WorkerMsg>();
        let statuses: Arc<Mutex<VecDeque<StemJobStatus>>> = Arc::new(Mutex::new(VecDeque::new()));
        let cancelled: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
        let worker_statuses = statuses.clone();
        let worker_cancelled = cancelled.clone();
        let worker_app = app.clone();
        std::thread::Builder::new()
            .name("stems-worker".into())
            .spawn(move || worker_main(worker_app, rx, worker_statuses, worker_cancelled))
            .expect("spawn stems worker");
        Self { app, tx, statuses, cancelled }
    }

    pub fn enqueue(&self, track_id: String, src_path: String) -> Result<(), String> {
        self.cancelled.lock().unwrap().remove(&track_id); // a fresh request supersedes an old cancel
        {
            let mut s = self.statuses.lock().unwrap();
            if let Some(existing) = s.iter_mut().find(|j| j.track_id == track_id) {
                if matches!(existing.state, JobState::Queued | JobState::Decoding | JobState::Analyzing) {
                    return Ok(()); // already in flight
                }
                existing.state = JobState::Queued;
                existing.message = None;
            } else {
                s.push_back(StemJobStatus { track_id: track_id.clone(), state: JobState::Queued, message: None });
            }
        }
        log::info!("[stagehand] stems {} enqueued ({})", track_id, src_path);
        self.tx
            .send(WorkerMsg::Run(Job { track_id, src_path }))
            .map_err(|e| e.to_string())
    }

    /// Cancel a queued job (it is skipped) or a running one (its result is discarded
    /// instead of installed - the sidecar itself runs to completion).
    pub fn cancel(&self, track_id: String) {
        self.cancelled.lock().unwrap().insert(track_id.clone());
        set_state(&self.app, &self.statuses, &track_id, JobState::Error, Some("cancelled".into()));
    }

    pub fn status(&self) -> Vec<StemJobStatus> {
        self.statuses.lock().unwrap().iter().cloned().collect()
    }
}

fn set_state(
    app: &AppHandle,
    statuses: &Arc<Mutex<VecDeque<StemJobStatus>>>,
    track_id: &str,
    state: JobState,
    message: Option<String>,
) {
    {
        let mut s = statuses.lock().unwrap();
        if let Some(j) = s.iter_mut().find(|j| j.track_id == track_id) {
            j.state = state;
            j.message = message.clone();
        }
    }
    let stage = match state {
        JobState::Queued => "queued",
        JobState::Decoding => "decoding",
        JobState::Analyzing => "separating",
        JobState::Done => "done",
        JobState::Error => "error",
    };
    let event = match state {
        JobState::Error => "stems_error",
        JobState::Done => "stems_done",
        _ => "stems_progress",
    };
    let _ = app.emit(event, json!({ "track_id": track_id, "stage": stage, "message": message }));
}

fn worker_main(
    app: AppHandle,
    rx: Receiver<WorkerMsg>,
    statuses: Arc<Mutex<VecDeque<StemJobStatus>>>,
    cancelled: Arc<Mutex<HashSet<String>>>,
) {
    while let Ok(WorkerMsg::Run(job)) = rx.recv() {
        if cancelled.lock().unwrap().remove(&job.track_id) {
            continue; // cancelled while queued
        }
        match process_job(&app, &statuses, &cancelled, &job) {
            Ok(()) => log::info!("[stagehand] stems {} done", job.track_id),
            Err(e) => {
                log::warn!("[stagehand] stems {} failed: {}", job.track_id, e);
                set_state(&app, &statuses, &job.track_id, JobState::Error, Some(e));
            }
        }
    }
}

/// `<APPDATA>/stems`
pub fn stems_root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("stems"))
}

/// Removes a file or directory when dropped (cleanup on every exit path).
struct Cleanup(PathBuf);
impl Drop for Cleanup {
    fn drop(&mut self) {
        if self.0.is_dir() {
            let _ = std::fs::remove_dir_all(&self.0);
        } else {
            let _ = std::fs::remove_file(&self.0);
        }
    }
}

fn process_job(
    app: &AppHandle,
    statuses: &Arc<Mutex<VecDeque<StemJobStatus>>>,
    cancelled: &Arc<Mutex<HashSet<String>>>,
    job: &Job,
) -> Result<(), String> {
    set_state(app, statuses, &job.track_id, JobState::Decoding, None);

    let bytes = std::fs::read(&job.src_path).map_err(|e| format!("read source: {e}"))?;
    let (samples, channels, sample_rate) = decode_to_samples(bytes)?;
    let tmp_wav = std::env::temp_dir().join(format!("stagehand_stems_{}.wav", job.track_id));
    let _wav_cleanup = Cleanup(tmp_wav.clone());
    write_wav_i16(&tmp_wav, &samples, channels, sample_rate).map_err(|e| format!("write wav: {e}"))?;
    drop(samples);

    let root = stems_root(app)?;
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let final_dir = root.join(&job.track_id);
    let work_dir = root.join(format!("{}.tmp", job.track_id));
    let _ = std::fs::remove_dir_all(&work_dir);
    let _work_cleanup = Cleanup(work_dir.clone()); // no-op once renamed into place

    set_state(app, statuses, &job.track_id, JobState::Analyzing, None);
    run_sidecar(app, &job.track_id, &tmp_wav, &work_dir)?;

    // Cancelled (or the track was deleted) while the sidecar ran: discard, don't install.
    if cancelled.lock().unwrap().remove(&job.track_id) {
        return Err("cancelled".into());
    }

    if !work_dir.join("rest.flac").exists() || !work_dir.join("guitar.flac").exists() {
        return Err("sidecar finished but stem files are missing".into());
    }

    // Swap in without ever leaving the song with no stems: park the old set, move the
    // new one in, and restore the old one if that fails.
    let old_dir = root.join(format!("{}.old", job.track_id));
    let _ = std::fs::remove_dir_all(&old_dir);
    let had_old = final_dir.exists();
    if had_old {
        std::fs::rename(&final_dir, &old_dir).map_err(|e| format!("replace old stems: {e}"))?;
    }
    if let Err(e) = std::fs::rename(&work_dir, &final_dir) {
        if had_old {
            let _ = std::fs::rename(&old_dir, &final_dir);
        }
        return Err(format!("install stems: {e}"));
    }
    let _ = std::fs::remove_dir_all(&old_dir);

    let rest = final_dir.join("rest.flac");
    let guitar = final_dir.join("guitar.flac");
    {
        let mut s = statuses.lock().unwrap();
        if let Some(j) = s.iter_mut().find(|j| j.track_id == job.track_id) {
            j.state = JobState::Done;
            j.message = None;
        }
    }
    let _ = app.emit("stems_done", json!({
        "track_id": job.track_id,
        "stage": "done",
        "rest": rest.to_string_lossy(),
        "guitar": guitar.to_string_lossy(),
    }));
    Ok(())
}

/// Minimal 16-bit PCM WAV writer (interleaved, 1 or 2 channels; extra channels are dropped).
fn write_wav_i16(path: &Path, samples: &[f32], channels: u16, sample_rate: u32) -> std::io::Result<()> {
    let src_ch = channels.max(1) as usize;
    let out_ch = src_ch.min(2);
    let frames = samples.len() / src_ch;
    let data_len = (frames * out_ch * 2) as u32;
    let mut f = std::io::BufWriter::new(std::fs::File::create(path)?);
    f.write_all(b"RIFF")?;
    f.write_all(&(36 + data_len).to_le_bytes())?;
    f.write_all(b"WAVEfmt ")?;
    f.write_all(&16u32.to_le_bytes())?;
    f.write_all(&1u16.to_le_bytes())?;
    f.write_all(&(out_ch as u16).to_le_bytes())?;
    f.write_all(&sample_rate.to_le_bytes())?;
    f.write_all(&(sample_rate * out_ch as u32 * 2).to_le_bytes())?;
    f.write_all(&((out_ch * 2) as u16).to_le_bytes())?;
    f.write_all(&16u16.to_le_bytes())?;
    f.write_all(b"data")?;
    f.write_all(&data_len.to_le_bytes())?;
    for fr in 0..frames {
        for c in 0..out_ch {
            let v = (samples[fr * src_ch + c].clamp(-1.0, 1.0) * 32767.0) as i16;
            f.write_all(&v.to_le_bytes())?;
        }
    }
    f.flush()
}

/// Locate the stems sidecar. Order: `STAGEHAND_STEMS` env var (`python:<interpreter>`
/// runs the unfrozen `sidecar/stems.py`, otherwise a path to a built exe), then the
/// bundled `<resources>/stems/stems.exe`, then `src-tauri/binaries/stems/stems.exe`.
fn sidecar_command(app: &AppHandle) -> Result<std::process::Command, String> {
    if let Ok(spec) = std::env::var("STAGEHAND_STEMS") {
        if let Some(py) = spec.strip_prefix("python:") {
            let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("sidecar").join("stems.py");
            let mut c = std::process::Command::new(py);
            c.arg(script);
            return Ok(c);
        }
        return Ok(std::process::Command::new(spec));
    }
    let exe = if cfg!(windows) { "stems.exe" } else { "stems" };
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(res) = app.path().resource_dir() {
        candidates.push(res.join("stems").join(exe));
        candidates.push(res.join("binaries").join("stems").join(exe));
    }
    candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries").join("stems").join(exe));
    for p in candidates {
        if p.exists() {
            return Ok(std::process::Command::new(p));
        }
    }
    Err("stem-separation sidecar not found (set STAGEHAND_STEMS for dev)".into())
}

fn run_sidecar(app: &AppHandle, track_id: &str, input_wav: &Path, out_dir: &Path) -> Result<(), String> {
    use std::process::Stdio;
    let mut cmd = sidecar_command(app)?;
    cmd.arg("--input").arg(input_wav).arg("--output-dir").arg(out_dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().map_err(|e| format!("spawn stems sidecar: {e}"))?;
    // Drain stderr on its own thread: torch/demucs write download progress there, and
    // an undrained pipe fills up and blocks the child while we wait on its stdout.
    let stderr_tail = child.stderr.take().map(|se| {
        std::thread::spawn(move || {
            let mut last = String::new();
            for line in BufReader::new(se).lines().map_while(Result::ok) {
                if !line.trim().is_empty() {
                    last = line;
                }
            }
            last
        })
    });
    if let Some(stdout) = child.stdout.take() {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) {
                if let Some(stage) = v.get("stage").and_then(|s| s.as_str()) {
                    if stage != "done" {
                        let _ = app.emit("stems_progress", json!({ "track_id": track_id, "stage": stage }));
                    }
                }
            }
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    let last_err = stderr_tail.and_then(|h| h.join().ok()).unwrap_or_default();
    if !status.success() {
        let msg = last_err.trim().to_string();
        return Err(if msg.is_empty() { "stem separation failed".into() } else { msg });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_writer_drops_extra_channels_and_sizes_header() {
        let path = std::env::temp_dir().join("stagehand_stems_test.wav");
        // 3 channels x 2 frames -> written as stereo (4 samples)
        let samples = [0.0f32, 0.5, 0.9, 0.0, -0.5, 0.9];
        write_wav_i16(&path, &samples, 3, 44100).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(u16::from_le_bytes([bytes[22], bytes[23]]), 2); // channels
        assert_eq!(u32::from_le_bytes([bytes[40], bytes[41], bytes[42], bytes[43]]), 8); // 2 frames * 2 ch * 2 B
        assert_eq!(bytes.len(), 44 + 8);
    }
}
