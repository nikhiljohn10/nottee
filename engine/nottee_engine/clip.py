"""Writes a piece of a recording as one file to keep or to send to somebody.

    python -m nottee_engine.clip   (what to do comes as JSON on standard input)

    {"dir": audio folder, "out": file to write, "format": "mp3" | "flac",
     "track": "both" | "mic" | "system", "spans": [{"start": s, "end": s}]}

The parts are put one after the other, in one channel, as the reader plays
them. The recording is only read. It is a process of its own, like the
transcription, so that the process that records is not slowed down.
"""

from __future__ import annotations

import json
import os
import sys
import traceback
from pathlib import Path

import numpy as np

from .audio_io import read_mono16k, track_path
from .common import TARGET_RATE, log

FADE = TARGET_RATE // 100  # 10 ms at every join, so that a cut does not click
LOUDEST = 0.98
BLOCK = TARGET_RATE * 30  # written in pieces: one huge write can exhaust libsndfile's stack
FORMATS = {"mp3": ("MP3", "MPEG_LAYER_III"), "flac": ("FLAC", "PCM_16")}


def join(audio: np.ndarray, spans: list[dict], fade: int = FADE) -> np.ndarray:
    """The spans of `audio` one after the other, faded at the joins."""
    total = len(audio)
    parts = []
    for span in spans:
        a = max(0, min(total, round(float(span["start"]) * TARGET_RATE)))
        b = max(a, min(total, round(float(span["end"]) * TARGET_RATE)))
        if b > a:
            parts.append(np.array(audio[a:b], dtype=np.float32))
    for index, part in enumerate(parts):
        n = min(fade, len(part) // 2)
        if n == 0:
            continue
        ramp = np.linspace(0.0, 1.0, n, dtype=np.float32)
        if index > 0:
            part[:n] *= ramp
        if index < len(parts) - 1:
            part[-n:] *= ramp[::-1]
    return np.concatenate(parts) if parts else np.zeros(0, dtype=np.float32)


def silence(audio: np.ndarray, mutes: list[dict], track: str, fade: int = FADE) -> np.ndarray:
    """The parts the owner muted, without their sound; the time stays."""
    mine = [m for m in mutes if m.get("track", "both") in ("both", track)]
    if not mine:
        return audio
    audio = np.array(audio, dtype=np.float32)
    for part in mine:
        a = max(0, round(float(part["start"]) * TARGET_RATE))
        b = min(len(audio), round(float(part["end"]) * TARGET_RATE))
        if b <= a:
            continue
        audio[a:b] = 0
        low, high = max(0, a - fade), min(len(audio), b + fade)
        audio[low:a] *= np.linspace(1.0, 0.0, a - low, dtype=np.float32)
        audio[b:high] *= np.linspace(0.0, 1.0, high - b, dtype=np.float32)
    return audio


def mix(tracks: list[np.ndarray]) -> np.ndarray:
    """The tracks on top of each other; all of it quieter when it would clip."""
    out = np.zeros(max(len(t) for t in tracks), dtype=np.float32)
    for track in tracks:
        out[: len(track)] += track
    peak = float(np.abs(out).max()) if len(out) else 0.0
    if peak > LOUDEST:
        out *= LOUDEST / peak
    return out


def write(path: Path, audio: np.ndarray, kind: str) -> None:
    import soundfile as sf

    container, subtype = FORMATS[kind]
    tmp = path.with_name(path.name + ".tmp")
    try:
        with sf.SoundFile(str(tmp), "w", samplerate=TARGET_RATE, channels=1, format=container, subtype=subtype) as file:
            for at in range(0, len(audio), BLOCK):
                file.write(audio[at : at + BLOCK])
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def make(spec: dict) -> dict:
    kind = str(spec["format"])
    if kind not in FORMATS:
        raise ValueError("Not a format nottee can write.")
    folder = Path(spec["dir"])
    wanted = ("mic", "system") if spec["track"] == "both" else (str(spec["track"]),)

    # Cut each track before the next one is read: a long meeting is large.
    def file_of(name: str) -> Path | None:
        # The copy without the echo (clean.py), when that is what is being played.
        copy = folder / f"{name}.clean.opus"
        return copy if spec.get("clean") and copy.is_file() and track_path(folder, name) else track_path(folder, name)

    found = [(name, path) for name, path in ((name, file_of(name)) for name in wanted) if path]
    mutes = spec.get("mutes") or []
    if not found:
        raise ValueError("This meeting has no recording of that track.")
    audio = mix([join(silence(read_mono16k(path), mutes, name), spec["spans"]) for name, path in found])
    if not len(audio):
        raise ValueError("There is no sound in the chosen part.")
    out = Path(spec["out"])
    write(out, audio, kind)
    return {"ok": True, "seconds": round(len(audio) / TARGET_RATE, 2), "bytes": out.stat().st_size}


def main() -> int:
    try:
        result = make(json.loads(sys.stdin.buffer.read().decode("utf-8")))
    except Exception as error:
        log(traceback.format_exc())
        print(json.dumps({"ok": False, "error": str(error) or type(error).__name__}), flush=True)
        return 1
    print(json.dumps(result), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
