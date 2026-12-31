"""A second copy of a recording that is easier to listen to: "Remove echo".

    python -m nottee_engine.clean   (what to do comes as JSON on standard input)

    {"dir": audio folder}

Two different echoes are removed. The microphone also hears what the
loudspeakers play: echo.py takes that out with the help of the other track. And
the voices of the others can carry the sound of the room they sit in; nobody has
those voices without the room, so here it is worked out from the sound itself:

  1. what the last third of a second predicts of the sound now is the room and
     not the voice (weighted prediction error, WPE), and is subtracted;
  2. what is left and does not rise above the voice dying away is turned down.

The recording is only read. The copies are for listening: the transcript and the
voices are always made from the recording itself, because this changes voices.
"""

from __future__ import annotations

import json
import os
import sys
import traceback
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

from .audio_io import read_mono16k, track_path
from .common import TARGET_RATE, log
from .echo import remove_echo

FRAME = 512
HOP = 128
TAPS = 40  # frames of the past that are looked at (0.32 s) ...
DELAY = 3  # ... but not the nearest ones (24 ms): they are the voice itself
ROUNDS = 4
BANDS = 16  # worked on together
BLOCK_S = 20  # worked on in pieces of this length ...
OVER_S = 1  # ... which overlap by this much on both sides
QUIET = 1e-4  # a piece with less sound than this is left as it is

# How strong the second step is. The owner chose these from three strengths by ear
# on 1 January 2027 (a stretch of a real meeting with a clear room echo).
STRENGTH = 2.0
FLOOR = 0.1
DIES_S = 0.5  # the time in which the room is taken to fall silent (by 60 dB)
AFTER = 5  # frames (40 ms) that still belong to the voice

WINDOW = np.sqrt(np.hanning(FRAME + 1)[:-1]).astype(np.float32)


def _spectrum(audio: np.ndarray) -> np.ndarray:
    padded = np.concatenate([np.zeros(FRAME, np.float32), audio, np.zeros(FRAME, np.float32)])
    frames = np.lib.stride_tricks.sliding_window_view(padded, FRAME)[::HOP]
    return np.fft.rfft(frames * WINDOW, axis=1).astype(np.complex64)


def _sound(spectrum: np.ndarray, length: int) -> np.ndarray:
    frames = np.fft.irfft(spectrum, FRAME, axis=1).astype(np.float32) * WINDOW
    out = np.zeros(len(frames) * HOP + FRAME, dtype=np.float32)
    for index, frame in enumerate(frames):
        out[index * HOP : index * HOP + FRAME] += frame
    out = out[FRAME : FRAME + length] / (FRAME / HOP / 2)
    return np.pad(out, (0, length - len(out)))


def without_room(spectrum: np.ndarray) -> np.ndarray:
    """Step 1, for each band on its own. `spectrum`: frames x bands."""
    count, bands = spectrum.shape
    now = spectrum.T
    voice = now
    for _ in range(ROUNDS):
        power = np.abs(voice) ** 2
        near = power.copy()
        near[:, 1:] += power[:, :-1]
        near[:, :-1] += power[:, 1:]
        weight = 1.0 / np.maximum(near / 3, 1e-10 * float(power.max()) + 1e-12)
        voice = np.empty_like(now)
        # A few bands at a time: all of them at once took 600 MB for each piece.
        for low in range(0, bands, BANDS):
            part = slice(low, low + BANDS)
            here = now[part]
            past = np.zeros((len(here), count, TAPS), dtype=np.complex64)
            for tap in range(min(TAPS, count - DELAY)):
                past[:, DELAY + tap :, tap] = here[:, : count - DELAY - tap]
            weighted = (np.conj(past) * weight[part][:, :, None]).transpose(0, 2, 1)
            own = np.matmul(weighted, past).astype(np.complex128)
            cross = np.matmul(weighted, here[:, :, None]).astype(np.complex128)
            scale = np.trace(own, axis1=1, axis2=2).real / TAPS
            own += (1e-4 * scale + 1e-12)[:, None, None] * np.eye(TAPS)
            filters = np.linalg.solve(own, cross).astype(np.complex64)
            voice[part] = here - np.matmul(past, filters)[:, :, 0]
    return voice.T


def turn_down(spectrum: np.ndarray) -> np.ndarray:
    """Step 2: the voice of 40 ms and more ago dies away; what does not rise
    above that is mostly room."""
    power = np.abs(spectrum) ** 2
    falls = np.exp(-2 * 6.9 * (HOP / TARGET_RATE) / DIES_S)
    first = falls**AFTER
    room = np.zeros(power.shape[1], dtype=power.dtype)
    mask = np.ones_like(power)
    for index in range(AFTER, len(power)):
        room = np.maximum(falls * room, first * power[index - AFTER])
        mask[index] = 1.0 - STRENGTH * room / np.maximum(power[index], 1e-12)
    mask = np.sqrt(np.clip(mask, FLOOR**2, 1.0))
    mask[1:-1] = (mask[:-2] + 2 * mask[1:-1] + mask[2:]) / 4
    mask[:, 1:-1] = (mask[:, :-2] + mask[:, 1:-1] + mask[:, 2:]) / 3
    return spectrum * mask


def _loudness(audio: np.ndarray) -> float:
    return float(np.sqrt(np.mean(np.square(audio, dtype=np.float64)))) if len(audio) else 0.0


def dry(audio: np.ndarray, progress=None) -> np.ndarray:
    """The track without the sound of the rooms, as loud as it was."""
    block, over = BLOCK_S * TARGET_RATE, OVER_S * TARGET_RATE

    def piece(start: int) -> tuple[int, np.ndarray]:
        low, high = max(0, start - over), min(len(audio), start + block + over)
        part = audio[low:high]
        if len(part) >= FRAME * 4 and _loudness(part) > QUIET:
            part = _sound(turn_down(without_room(_spectrum(part))), len(part))
        ramp = np.ones(len(part), dtype=np.float32)
        side = min(2 * over, len(part))
        if low > 0:
            ramp[:side] = np.linspace(0, 1, side, dtype=np.float32)
        if high < len(audio):
            ramp[-side:] = np.minimum(ramp[-side:], np.linspace(1, 0, side, dtype=np.float32))
        return low, np.stack([part * ramp, ramp])

    out = np.zeros((2, len(audio)), dtype=np.float32)
    starts = range(0, len(audio), block)
    # Half of the processor, so that the PC stays usable meanwhile.
    with ThreadPoolExecutor(max(1, (os.cpu_count() or 2) // 2)) as pool:
        for index, (low, part) in enumerate(pool.map(piece, starts)):
            out[:, low : low + part.shape[1]] += part
            if progress:
                progress((index + 1) / len(starts))
    result = out[0] / np.maximum(out[1], 1e-3)
    before, after = _loudness(audio), _loudness(result)
    if after > 0:
        result *= min(2.0, before / after)
    peak = float(np.abs(result).max()) if len(result) else 0.0
    return result * (0.98 / peak) if peak > 0.98 else result


def write_opus(path: Path, audio: np.ndarray) -> None:
    import soundfile as sf

    tmp = path.with_name(path.name + ".tmp")
    try:
        with sf.SoundFile(str(tmp), "w", samplerate=TARGET_RATE, channels=1, format="OGG", subtype="OPUS") as file:
            for at in range(0, len(audio), TARGET_RATE * 30):
                file.write(audio[at : at + TARGET_RATE * 30])
        check = sf.info(str(tmp))
        if abs(check.frames / check.samplerate - len(audio) / TARGET_RATE) > 0.5:
            raise RuntimeError("The cleaned copy came out with another length.")
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def tell(progress: float, step: str) -> None:
    print(json.dumps({"progress": round(progress, 3), "step": step}), flush=True)


def make(spec: dict) -> dict:
    folder = Path(spec["dir"])
    paths = {name: track_path(folder, name) for name in ("mic", "system")}
    if not any(paths.values()):
        raise ValueError("This meeting has no recording.")
    tell(0.0, "Reading the recording")
    others = read_mono16k(paths["system"]) if paths["system"] else None
    made: dict[str, str | None] = {"mic": None, "system": None}
    if paths["mic"] and others is not None:
        tell(0.03, "Removing the loudspeakers from your track")
        mine, info = remove_echo(read_mono16k(paths["mic"]), others)
        if info["echo"]:
            write_opus(folder / "mic.clean.opus", mine)
            made["mic"] = "mic.clean.opus"
        del mine
    if others is not None:
        step = "Removing the room sound from the other voices"
        tell(0.1, step)
        write_opus(folder / "system.clean.opus", dry(others, lambda p: tell(0.1 + 0.88 * p, step)))
        made["system"] = "system.clean.opus"
    if not any(made.values()):
        raise ValueError(
            "There is nothing to clean: no echo was found in your microphone, and nobody else was recorded."
        )
    return {"ok": True, "tracks": made}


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
