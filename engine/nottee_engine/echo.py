"""Loudspeaker echo: remove the other people from the microphone track.

With loudspeakers the microphone also records what the computer plays. The
system track holds that same sound cleanly, so it can be subtracted:

  1. follow the delay between the two tracks through the recording,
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
SMEAR_FRAMES = 14  # about 220 ms of room reverberation
SMEAR_DECAY = 0.82
OVERSUBTRACT = 2.5
FLOOR = 0.05


# The delay between the two tracks is not one number. On a real recording of
# 88 minutes (measured on 24 December 2026) it stayed put for seconds to
# minutes and then jumped, between 70 and 380 ms: the recorder had put 100 ms
# of silence into a track each time a chunk arrived late. One delay for the
# whole meeting matched so badly that the meeting counted as "no echo". So the
# delay is followed through the recording in short windows.
TRACK_WIN_S = 4.0
TRACK_HOP_S = 2.0
# How far the peak of a window must stand above the rest to count. On that
# recording 95.5% of the windows with sound were above 8; with the tracks
# paired wrongly (what headphones give) 1.6% were.
CLEAR_PEAK = 8.0
ECHO_WINDOWS = 0.3  # this share of clear windows means: loudspeakers
EARLY_S = 0.05  # the microphone may also be this much early
FINE_S = 0.05  # word_share() looks at the energy in steps of this length


def _peak(mic: np.ndarray, system: np.ndarray, rate: int, max_s: float) -> tuple[int, float]:
    """Delay of the system sound in the microphone for one window, in samples,
    and how clearly it stands out. Phase transform: only the timing counts,
    not the loudness, so the peak is sharp even in a reverberant room."""
    size = 1 << int(np.ceil(np.log2(len(mic) + len(system))))
    cross = np.fft.rfft(mic, size) * np.conj(np.fft.rfft(system, size))
    cross /= np.maximum(np.abs(cross), 1e-12)
    freq = np.fft.rfftfreq(size, 1.0 / rate)
    cross[(freq < 200) | (freq > 3800)] = 0  # where speech is
    corr = np.fft.irfft(cross, size)
    early, late = int(EARLY_S * rate), int(max_s * rate)
    part = np.concatenate([corr[-early:], corr[: late + 1]])
    at = int(np.argmax(part))
    spread = float(np.std(part))
    return at - early, float(part[at] / spread) if spread > 0 else 0.0


def delay_track(mic: np.ndarray, system: np.ndarray, rate: int = TARGET_RATE, max_s: float = 0.6) -> dict:
    """The delay of the system sound in the microphone, window by window.

    `delays` holds one delay in samples per window; `hop` and `win` say where
    the windows lie. `echo` is False with headphones: then hardly any window
    shows a clear delay."""
    n = min(len(mic), len(system))
    none = {
        "echo": False,
        "correlation": 0.0,
        "clearShare": 0.0,
        "delayMs": 0,
        "delayMinMs": 0,
        "delayMaxMs": 0,
        "delayChanges": 0,
        "delays": [],
        "hop": int(TRACK_HOP_S * rate),
        "win": int(TRACK_WIN_S * rate),
    }
    if n < rate * 3:
        return {**none, "reason": "too short"}
    win = min(int(TRACK_WIN_S * rate), n)
    hop = int(TRACK_HOP_S * rate)
    starts = list(range(0, n - win + 1, hop))
    level = np.array([float(np.sqrt(np.mean(np.square(system[a : a + win], dtype=np.float64)))) for a in starts])
    if level.max() <= 0 or not mic[:n].any():
        return {**none, "reason": "a track is silent", "hop": hop, "win": win}
    # Windows in which the computer played something worth measuring.
    sound = level >= max(1e-4, 0.1 * float(np.percentile(level, 95)))
    found = np.zeros(len(starts), dtype=np.int64)
    clear = np.zeros(len(starts), dtype=bool)
    for k, a in enumerate(starts):
        if not sound[k]:
            continue
        found[k], quality = _peak(mic[a : a + win], system[a : a + win], rate, max_s)
        clear[k] = quality >= CLEAR_PEAK
    share = float(clear.sum() / max(1, sound.sum()))
    info = {**none, "hop": hop, "win": win, "correlation": round(share, 3), "clearShare": round(share, 3)}
    if share < ECHO_WINDOWS or clear.sum() < 2:
        return info
    # Windows without a clear delay take the one of the nearest window that
    # has one; a single window that disagrees with both neighbours is noise.
    known = np.flatnonzero(clear)
    nearest = known[np.argmin(np.abs(np.arange(len(starts))[:, None] - known[None, :]), axis=1)]
    delays = found[nearest]
    if len(delays) >= 3:
        middle = np.median(np.stack([delays[:-2], delays[1:-1], delays[2:]]), axis=0).astype(np.int64)
        delays = np.concatenate([delays[:1], middle, delays[-1:]])
    steps = np.abs(np.diff(delays))
    info.update(
        {
            "echo": True,
            "delays": [int(d) for d in delays],
            "delayMs": int(round(float(np.median(found[clear])) * 1000 / rate)),
            "delayMinMs": int(round(int(delays.min()) * 1000 / rate)),
            "delayMaxMs": int(round(int(delays.max()) * 1000 / rate)),
            "delayChanges": int((steps > rate // 100).sum()),
        }
    )
    return info


def align(system: np.ndarray, n: int, track: dict) -> np.ndarray:
    """The system track moved to where the microphone hears it: each stretch
    by the delay of the window nearest to it."""
    aligned = np.zeros(n, dtype=np.float32)
    delays, hop, win = track["delays"], track["hop"], track["win"]
    for k, delay in enumerate(delays):
        centre = k * hop + win // 2
        a = 0 if k == 0 else centre - hop // 2
        b = n if k == len(delays) - 1 else min(n, centre + hop - hop // 2)
        lo, hi = max(a, delay, 0), min(b, len(system) + delay)
        if hi > lo:
            aligned[lo:hi] = system[lo - delay : hi - delay]
    return aligned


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
        out[start : start + FRAME] += frames[i]
        norm[start : start + FRAME] += window**2
    norm[norm < 1e-3] = 1.0
    return (out / norm)[:length]


def remove_echo(mic: np.ndarray, system: np.ndarray, rate: int = TARGET_RATE) -> tuple[np.ndarray, dict]:
    """Returns (microphone track with the echo attenuated, statistics).

    statistics["echoShare"]: per second, how much of the microphone's energy
    was removed (0 = nothing, 1 = everything). The transcript uses it to drop
    lines that were only echo. statistics["fine"]: the energy before and the
    energy removed in steps of FINE_S, for word_share().
    """
    track = delay_track(mic, system, rate)
    info = {k: v for k, v in track.items() if k not in ("delays", "hop", "win")}
    seconds = int(np.ceil(len(mic) / rate))
    if not info["echo"]:
        info["echoShare"] = [0.0] * seconds
        return mic, info

    n = len(mic)
    aligned = align(system, n, track)

    cleaned = np.zeros(n, dtype=np.float32)
    removed = np.zeros(seconds, dtype=np.float64)
    total = np.zeros(seconds, dtype=np.float64)
    steps = int(np.ceil(n / rate / FINE_S)) + 1
    fine_total = np.zeros(steps, dtype=np.float64)
    fine_removed = np.zeros(steps, dtype=np.float64)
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
        mask = 1.0 - OVERSUBTRACT * (smeared**2) / np.maximum(mag_m**2, 1e-10)
        mask = np.clip(mask, FLOOR, 1.0).astype(np.float32)
        # Smooth over neighbouring bands so isolated bins do not chirp.
        mask[:, 1:-1] = (mask[:, :-2] + mask[:, 1:-1] + mask[:, 2:]) / 3.0
        out = _istft(M * mask, len(m))
        keep = min(len(out), block) if end - start > block else len(out)
        cleaned[start : start + keep] = out[:keep]

        before = (mag_m**2).sum(axis=1)
        after = ((mag_m * mask) ** 2).sum(axis=1)
        for i in range(len(before)):
            second = (start + i * HOP) // rate
            if second < seconds:
                total[second] += before[i]
                removed[second] += before[i] - after[i]
        # The block after this one covers the overlap again: count it once.
        count = min(len(before), block // HOP) if end - start > block else len(before)
        at = ((start + np.arange(count) * HOP + FRAME // 2) / rate / FINE_S).astype(int)
        at = np.minimum(at, steps - 1)
        np.add.at(fine_total, at, before[:count])
        np.add.at(fine_removed, at, (before - after)[:count])
    share = np.where(total > 0, removed / np.maximum(total, 1e-12), 0.0)
    info["echoShare"] = [round(float(v), 3) for v in share]
    info["fine"] = (fine_total, fine_removed)
    info["meanEchoShare"] = round(float(share.mean()) if len(share) else 0.0, 3)
    return cleaned, info


def word_share(info: dict, start: float, end: float) -> float | None:
    """Share of the energy between two times that was echo; None when it is
    not known. Unlike echo_share() this weighs loud moments more, so the
    pause next to a word does not count, and it is fine enough for a word."""
    if "fine" not in info:
        return None
    total, removed = info["fine"]
    a = max(0, int(start / FINE_S))
    b = min(len(total), max(a + 1, int(np.ceil(end / FINE_S))))
    energy = float(total[a:b].sum()) if b > a else 0.0
    return float(removed[a:b].sum()) / energy if energy > 0 else None


def echo_share(info: dict, start: float, end: float) -> float:
    """Average share of removed energy between two times, in seconds."""
    share = info.get("echoShare") or []
    a = max(0, int(start))
    b = min(len(share), int(np.ceil(end)))
    if b <= a:
        return 0.0
    return float(np.mean(share[a:b]))
