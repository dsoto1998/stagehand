"""Run the frozen beat detector on a synthetic 120 BPM click and check the result.

A PyInstaller build can succeed and still fail at runtime, so the release
workflow runs this before the installer is built.

Usage: python sidecar/ci/smoke_test.py <beat_detect folder>
"""

import array
import json
import math
import random
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

RATE, BPM, SECONDS = 44100, 120, 30


def write_click(path):
    random.seed(1)
    n = RATE * SECONDS
    audio = [0.0] * n
    beat = 60 / BPM
    for i in range(int((SECONDS - 1) / beat)):
        start = int(i * beat * RATE)
        freq, amp = (60, 0.9) if i % 4 == 0 else (180, 0.5)
        for k in range(int(0.12 * RATE)):
            audio[start + k] += amp * math.exp(-k / (0.03 * RATE)) * math.sin(2 * math.pi * freq * k / RATE)
        for half in (0, 0.5):
            hat = int((i + half) * beat * RATE)
            for k in range(int(0.03 * RATE)):
                audio[hat + k] += 0.15 * math.exp(-k / (0.006 * RATE)) * (random.random() * 2 - 1)
    pcm = array.array("h", [int(max(-1, min(1, x)) * 32000) for x in audio])
    with wave.open(str(path), "wb") as w:
        w.setparams((1, 2, RATE, n, "NONE", ""))
        w.writeframes(pcm.tobytes())


def main():
    folder = Path(sys.argv[1])
    models = list(folder.glob("**/madmom/models/**/*.pkl"))
    assert not models, f"non-commercial madmom models were bundled: {models[:3]}"
    with tempfile.TemporaryDirectory() as tmp:
        wav, out = Path(tmp) / "click.wav", Path(tmp) / "out.json"
        write_click(wav)
        subprocess.run(
            [str(folder / "beat_detect.exe"), "--input", str(wav), "--output", str(out)],
            check=True, timeout=300,
        )
        result = json.loads(out.read_text(encoding="utf-8"))
    print("engine", result["engine"], "bpm", result["tempoBpm"], "beats", len(result["beats"]))
    assert abs(result["tempoBpm"] - BPM) < 3, "wrong tempo"
    assert len(result["beats"]) > 40, "too few beats"


if __name__ == "__main__":
    main()
