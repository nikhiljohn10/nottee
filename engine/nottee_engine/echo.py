"""Loudspeaker echo: remove the other people from the microphone track.

With loudspeakers the microphone also records what the computer plays. The
system track holds that same sound cleanly, so it can be subtracted:

  1. find the delay between the two tracks,
  2. learn, per frequency band, how loud the system sound arrives at the
     microphone (the room's "echo path"),
  3. attenuate every moment and frequency of the microphone track that the
     echo explains, and keep what it does not explain: the owner's own voice.

This is an echo suppressor working on spectra, not a sample-accurate echo
canceller. It is enough for speech recognition, which is its only use: the
recording on disk stays untouched.
"""

from __future__ import annotations

import numpy as np

from .common import TARGET_RATE

FRAME = 512
HOP = 256
SMEAR_FRAMES = 14           # about 220 ms of room reverberation
SMEAR_DECAY = 0.82
OVERSUBTRACT = 2.5
FLOOR = 0.05


def _envelope(x: np.ndarray, step: int) -> np.ndarray:
    usable = (len(x) // step) * step
    return np.abs(x[:usable]).reshape(-1, step).mean(axis=1).astype(np.float64)


def find_delay(mic: np.ndarray, system: np.ndarray, rate: int = TARGET_RATE, max_s: float = 0.6) -> dict:
    """How much later the microphone has the system sound, from the loudness
    curves in 2 ms steps. `correlation` near zero means: no echo (headphones)."""
    step = rate // 500
    a = _envelope(mic, step)
    b = _envelope(system, step)
    n = min(len(a), len(b))
    if n < 500 * 3:
        return {"echo": False, "correlation": 0.0, "delayMs": 0, "reason": "too short"}
    a, b = a[:n], b[:n]
    # Use the loudest stretch of the system track, up to two minutes.
    window = min(n, 500 * 120)
    if n > window:
        # Sliding sum through a running total: fast for meetings of any length.
        total = np.concatenate([[0.0], np.cumsum(b)])
        starts = np.arange(0, n - window + 1, 500 * 10)
        start = int(starts[int(np.argmax(total[starts + window] - total[starts]))])
        a, b = a[start: start + window], b[start: start + window]
        n = window
    a = a - a.mean()
    b = b - b.mean()
    if not a.any() or not b.any():
        return {"echo": False, "correlation": 0.0, "delayMs": 0, "reason": "a track is silent"}
    max_lag = int(max_s * 500)
    best, best_lag = -1.0, 0
    for lag in range(-50, max_lag + 1):
        if lag >= 0:
            x, y = a[lag:], b[: n - lag]
        else:
            x, y = a[: n + lag], b[-lag:]
        denom = float(np.sqrt(np.dot(x, x) * np.dot(y, y)))
        if denom == 0:
            continue
        corr = float(np.dot(x, y) / denom)
        if corr > best:
            best, best_lag = corr, lag
    return {"echo": best >= 0.3, "correlation": round(best, 3), "delayMs": int(best_lag * 2)}


def _stft(x: np.ndarray) -> np.ndarray:
    window = np.hanning(FRAME).astype(np.float32)
    count = 1 + max(0, (len(x) - FRAME) // HOP)
    index = np.arange(FRAME)[None, :] + HOP * np.arange(count)[:, None]
    return np.fft.rfft(x[index] * window, axis=1)


def _istft(spec: np.ndarray, length: int) -> np.ndarray:
    window = np.hanning(FRAME).astype(np.float32)
    frames = np.fft.irfft(spec, n=FRAME, axis=1).astype(np.float32) * window
    out = np.zeros(length + FRAME, dtype=np.float32)
    norm = np.zeros(length + FRAME, dtype=np.float32)
    for i in range(len(frames)):
        start = i * HOP
        out[start: start + FRAME] += frames[i]
        norm[start: start + FRAME] += window ** 2
    norm[norm < 1e-3] = 1.0
    return (out / norm)[:length]


def remove_echo(mic: np.ndarray, system: np.ndarray, rate: int = TARGET_RATE) -> tuple[np.ndarray, dict]:
    """Returns (microphone track with the echo attenuated, statistics).

    statistics["echoShare"]: per second, how much of the microphone's energy
    was removed (0 = nothing, 1 = everything). The transcript uses it to drop
    lines that were only echo.
    """
    info = find_delay(mic, system, rate)
    seconds = int(np.ceil(len(mic) / rate))
    if not info["echo"]:
        info["echoShare"] = [0.0] * seconds
        return mic, info

    delay = int(info["delayMs"] * rate / 1000)
    n = len(mic)
    aligned = np.zeros(n, dtype=np.float32)
    if delay >= 0:
        take = max(0, min(n - delay, len(system)))
        aligned[delay: delay + take] = system[:take]
    else:
        take = max(0, min(n, len(system) + delay))
        aligned[:take] = system[-delay: -delay + take]

    cleaned = np.zeros(n, dtype=np.float32)
    removed = np.zeros(seconds, dtype=np.float64)
    total = np.zeros(seconds, dtype=np.float64)
    block = rate * 60
    overlap = FRAME
    for start in range(0, n, block):
        end = min(n, start + block + overlap)
        m = mic[start:end]
        s = aligned[start:end]
        if len(m) < FRAME * 2:
            cleaned[start:end] = m
            continue
        M = _stft(m)
        S = _stft(s)
        mag_m = np.abs(M)
        mag_s = np.abs(S)

        # Echo path per band: how loud the system sound arrives, taken from
        # the moments where the system is loud. The median ignores the
        # moments where the owner talks at the same time.
        frame_energy = mag_s.sum(axis=1)
        gain = np.zeros(mag_s.shape[1], dtype=np.float32)
        if frame_energy.max() > 0:
            loud = frame_energy > max(frame_energy.max() * 0.05, np.percentile(frame_energy, 60))
            if loud.sum() >= 8:
                ratio = mag_m[loud] / np.maximum(mag_s[loud], 1e-6)
                gain = np.median(ratio, axis=0).astype(np.float32)
        echo = mag_s * gain
        # Reverberation: the room keeps sounding after the loudspeaker stops.
        smeared = echo.copy()
        tail = echo.copy()
        for _ in range(SMEAR_FRAMES):
            tail = np.vstack([np.zeros((1, tail.shape[1]), dtype=tail.dtype), tail[:-1]]) * SMEAR_DECAY
            np.maximum(smeared, tail, out=smeared)
        mask = 1.0 - OVERSUBTRACT * (smeared ** 2) / np.maximum(mag_m ** 2, 1e-10)
        mask = np.clip(mask, FLOOR, 1.0).astype(np.float32)
        # Smooth over neighbouring bands so isolated bins do not chirp.
        mask[:, 1:-1] = (mask[:, :-2] + mask[:, 1:-1] + mask[:, 2:]) / 3.0
        out = _istft(M * mask, len(m))
        keep = min(len(out), block) if end - start > block else len(out)
        cleaned[start: start + keep] = out[:keep]

        before = (mag_m ** 2).sum(axis=1)
        after = ((mag_m * mask) ** 2).sum(axis=1)
        for i in range(len(before)):
            second = (start + i * HOP) // rate
            if second < seconds:
                total[second] += before[i]
                removed[second] += before[i] - after[i]
    share = np.where(total > 0, removed / np.maximum(total, 1e-12), 0.0)
    info["echoShare"] = [round(float(v), 3) for v in share]
    info["meanEchoShare"] = round(float(share.mean()) if len(share) else 0.0, 3)
    return cleaned, info


def echo_share(info: dict, start: float, end: float) -> float:
    """Average share of removed energy between two times, in seconds."""
    share = info.get("echoShare") or []
    a = max(0, int(start))
    b = min(len(share), int(np.ceil(end)))
    if b <= a:
        return 0.0
    return float(np.mean(share[a:b]))
