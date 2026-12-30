# Third-party software

Stagehand as a whole is licensed under the GNU GPL, version 3. These parts are by others and keep their own licenses.

## Included in this repository

| Component | Where | License |
|---|---|---|
| [Rubber Band Library](https://breakfastquay.com/rubberband/) | `src-tauri/vendor/rubberband/` | GPL 2 or later ([COPYING](src-tauri/vendor/rubberband/COPYING)). Bundled extras keep the licenses in their own folders. |
| [jsmediatags](https://github.com/aadsm/jsmediatags) | `renderer/js/vendor/` | BSD 3-Clause ([license](renderer/js/vendor/jsmediatags.LICENSE)) |

## Downloaded when you build

| Component | License |
|---|---|
| Steinberg ASIO SDK | Used under its GPL version 3 option |
| Rust crates (Tauri, cpal, rodio, symphonia, vst3 and others) | Listed in `src-tauri/Cargo.lock`; each crate states its own license |

## Python helpers

| Component | License |
|---|---|
| [Beat This!](https://github.com/CPJKU/beat_this), code and model weights | MIT |
| [madmom](https://github.com/CPJKU/madmom), source code | BSD |
| PyTorch, librosa, NumPy and other packages | See `sidecar/requirements.txt`; each package states its own license |

madmom's **model files** are CC BY-NC-SA 4.0 (non-commercial). Stagehand does not use them, and `sidecar/beat_detect.spec` leaves them out of the packaged app. Please keep it that way.

The optional guitar-stem helper uses [Demucs](https://github.com/facebookresearch/demucs). Demucs and its model are not included; they download when you set the helper up.

## Not included

The spoken count-off uses recordings you supply. Please don't commit commercial guide samples, or any music, to this repository.
