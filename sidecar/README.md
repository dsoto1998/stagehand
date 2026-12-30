# Stagehand beat-detection sidecar

`beat_detect.py` wraps [Beat This!](https://github.com/CPJKU/beat_this) (CPJKU)
with madmom DBN post-processing to analyze one audio file and emit a beat-grid
JSON descriptor consumed by the Stagehand **Create Click Track** feature.
[BeatNet](https://github.com/mjhydri/BeatNet) (CC BY 4.0) remains selectable via
`--engine beatnet` for local experiments, but it is not part of the frozen build
the app ships (it pins `numba==0.54.1`, which has no Python 3.10 wheels) and the
app never requests it.

## What the app expects

At runtime the Tauri backend (`src-tauri/src/click_track.rs`) locates the frozen
PyInstaller **onedir** build and runs its executable directly (`std::process`):

```
beat_detect/beat_detect.exe --input <mono wav> --output <APPDATA>/com.stagehand.rehearsal/clicktracks/<trackId>.json
```

Resolution order: `STAGEHAND_BEAT_DETECT` env var → `<app resource dir>/beat_detect/beat_detect.exe`
→ `src-tauri/binaries/beat_detect/beat_detect.exe` (dev fallback).

`STAGEHAND_BEAT_DETECT` accepts either a path to a built `beat_detect.exe`, or
`python:<path to a Python interpreter>` to run the unfrozen `beat_detect.py`
directly (fast local dev loop, no PyInstaller build needed) — e.g.:
```
set STAGEHAND_BEAT_DETECT=python:C:\path\to\stagehand\sidecar\.venv\Scripts\python.exe
```

- stdout: one JSON object per line — `{"stage":"loading"}`, `{"stage":"analyzing"}`,
  `{"stage":"done", ...}`. The backend re-emits these as `clicktrack_progress` events.
- exit 0 + the `--output` file written on success; non-zero + stderr message on failure.

Descriptor shape:

```json
{
  "version": 1,
  "engine": "beat-this-dbn",
  "beats": [{ "t": 0.51, "pos": 1 }, { "t": 1.0, "pos": 2 }, ...],
  "numerator": 4,
  "tempoBpm": 120.0,
  "generatedAt": 1730000000000
}
```

`pos` is the 1-indexed beat position within the bar (`1` = downbeat).

## Local development

`madmom` only builds on **Python 3.10**. From the repo root:

```sh
py -3.10 -m venv sidecar/.venv
sidecar/.venv/Scripts/pip install --index-url https://download.pytorch.org/whl/cpu torch torchaudio
sidecar/.venv/Scripts/pip install -r sidecar/requirements.txt
```

To also exercise the `--engine beatnet` path locally, add `BeatNet==1.1.3` in a
**Python 3.9** venv (it will not install on 3.10 — see `requirements.txt`).

Run it directly:

```sh
sidecar/.venv/Scripts/python sidecar/beat_detect.py --input some.wav --output out.json
```

### Building the frozen binary

```sh
sidecar/.venv/Scripts/pip install pyinstaller
sidecar/.venv/Scripts/pyinstaller sidecar/beat_detect.spec --noconfirm \
  --distpath sidecar/dist --workpath sidecar/build
```

Then stage the onedir folder for local dev (copy *contents*, not the folder itself
— `src-tauri/binaries/beat_detect/` already exists with a tracked `.gitkeep`):

```
mkdir -p src-tauri/binaries/beat_detect
cp -r sidecar/dist/beat_detect/*  src-tauri/binaries/beat_detect/
```

`src-tauri/binaries/beat_detect/` contents are git-ignored except `.gitkeep`
(~400 MB when built; CI rebuilds it on every release — the `.gitkeep` exists only
so `tauri.conf.json`'s `bundle.resources` glob always matches at least one file,
since Tauri hard-fails the build on a zero-match glob). `tauri.conf.json` maps
`binaries/beat_detect/**/*` into the installer's resource dir. See
`.github/workflows/release.yml`.

## CI

The release workflow installs Python 3.10, `pip install`s this `requirements.txt`,
fetches the Beat This! checkpoint into the torch hub cache (so `beat_detect.spec`
can bundle it), runs PyInstaller with `beat_detect.spec`, and stages the output
under `src-tauri/binaries/` before `tauri-action` builds the installer.

## Guitar-stem sidecar (`stems.py`)

Separates a song with Demucs `htdemucs_6s` and writes `rest.flac` (everything
but guitar) and `guitar.flac` to `<APPDATA>/stems/<trackId>/`. The app mixes
them live: `rest + level * guitar` (level 0 = guitar removed, 1 = original).
Right-click a song → **Separate Guitar Stem**; the bottom player then shows a
guitar-level slider (default 30%, double-click resets, remembered per song).

Dev setup (separate venv — see `requirements-stems.txt`):

```
py -3.10 -m venv sidecar/.venv-stems
sidecar/.venv-stems/Scripts/pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu124
sidecar/.venv-stems/Scripts/pip install -r sidecar/requirements-stems.txt
set STAGEHAND_STEMS=python:C:\path\to\stagehand\sidecar\.venv-stems\Scripts\python.exe
```

Uses the GPU when torch sees one (~12x realtime on an RTX 4070); CPU works but
is slow. Not yet part of the frozen/CI build — resolution order mirrors
`beat_detect`: `STAGEHAND_STEMS` → `<resources>/stems/stems.exe` →
`src-tauri/binaries/stems/stems.exe`.
