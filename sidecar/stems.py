"""
stems — Stagehand guitar-stem sidecar.

Runs Demucs (htdemucs_6s) on one stereo audio file and writes two 16-bit FLAC files:

    guitar.flac  the separated guitar stem
    rest.flac    vocals + drums + bass + piano + other, summed

The app mixes them at playback: rest + level * guitar, so a level of 1.0 is the
original recording and 0.0 is guitar fully removed.

Usage:
    stems --input <stereo wav> --output-dir <dir>

Progress is written to stdout as one JSON object per line:
    {"stage": "loading"}
    {"stage": "separating"}
    {"stage": "writing"}
    {"stage": "done", "sampleRate": 44100, "seconds": 241.3, "device": "cuda"}

On failure: a message on stderr and a non-zero exit code.

Uses the GPU when torch sees one (about 12x realtime on an RTX 4070), otherwise
the CPU (much slower). The model weights download on first use.
"""

import argparse
import json
import os
import sys
import time

MODEL = "htdemucs_6s"


def log(**kw):
    sys.stdout.write(json.dumps(kw) + "\n")
    sys.stdout.flush()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--output-dir", required=True)
    ap.add_argument("--shifts", type=int, default=1, help="random-shift ensemble (1 = fast, higher = cleaner but slower)")
    args = ap.parse_args()

    log(stage="loading")
    import numpy as np
    import soundfile as sf
    import torch
    import torchaudio
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    device = "cuda" if torch.cuda.is_available() else "cpu"
    model = get_model(MODEL)
    model.eval()
    sr_model = model.samplerate  # 44100

    data, sr = sf.read(args.input, dtype="float32", always_2d=True)
    wav = torch.from_numpy(data.T.copy())  # (channels, samples)
    if wav.shape[0] == 1:
        wav = wav.repeat(2, 1)
    elif wav.shape[0] > 2:
        wav = wav[:2]
    if sr != sr_model:
        wav = torchaudio.functional.resample(wav, sr, sr_model)

    # Same normalisation the demucs CLI applies, undone after separation.
    ref = wav.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    wav_n = (wav - mean) / std

    log(stage="separating")
    with torch.no_grad():
        out = apply_model(
            model, wav_n[None], device=device, shifts=args.shifts,
            split=True, overlap=0.25, progress=False,
        )[0]
    out = out * std + mean  # (sources, channels, samples)

    names = list(model.sources)  # drums, bass, other, vocals, guitar, piano
    gi = names.index("guitar")
    guitar = out[gi]
    rest = out.sum(0) - guitar

    log(stage="writing")
    os.makedirs(args.output_dir, exist_ok=True)
    # Separated stems can overshoot full scale slightly. Scale both by the same factor
    # (only when needed) rather than clipping each: rest + guitar then stays the mix,
    # just a touch quieter, and 100% never clips.
    peak = max(float(guitar.abs().max()), float(rest.abs().max()), float((guitar + rest).abs().max()))
    scale = min(1.0, 0.999 / peak) if peak > 0 else 1.0
    for name, stem in (("guitar", guitar), ("rest", rest)):
        arr = (stem * scale).cpu().numpy().T
        sf.write(os.path.join(args.output_dir, f"{name}.flac"), arr, sr_model, subtype="PCM_16")

    log(stage="done", sampleRate=sr_model, seconds=round(wav.shape[1] / sr_model, 2), device=device)


if __name__ == "__main__":
    try:
        t0 = time.time()
        main()
    except Exception as e:  # noqa: BLE001
        sys.stderr.write(f"{type(e).__name__}: {e}\n")
        sys.exit(1)
