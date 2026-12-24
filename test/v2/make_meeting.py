"""Builds a fake meeting for the v2 tests from the sentences of make-speech.ps1.

  system.wav   two remote people taking turns (48 kHz stereo, like a real
               loopback device)
  mic.wav      the owner's own two sentences, plus, unless --headphones is
               given, the remote people as a loudspeaker echo: delayed,
               quieter and with room reverberation (16 kHz mono)
  meeting.json when each sentence starts and who says it

With --second it builds another meeting: the same two remote voices saying
different sentences, for testing recognition across meetings.

Usage: python make_meeting.py <speech folder> <output folder> [--headphones] [--second]
"""

import json
import sys
from pathlib import Path

import numpy as np
import soundfile as sf

RATE = 16000
PLAN = [  # (file, start in seconds, who)
    ("remote-a-1", 1.0, "remote-a"),
    ("remote-b-1", 8.5, "remote-b"),
    ("owner-1", 16.0, "owner"),
    ("remote-a-2", 22.5, "remote-a"),
    ("remote-b-2", 30.0, "remote-b"),
    ("owner-2", 36.5, "owner"),
    ("remote-a-3", 44.0, "remote-a"),
    ("remote-b-3", 52.0, "remote-b"),
]
SECOND = [
    ("next-a-1", 1.0, "remote-a"),
    ("next-b-1", 8.0, "remote-b"),
    ("next-owner-1", 14.5, "owner"),
    ("next-a-2", 21.0, "remote-a"),
    ("next-b-2", 28.0, "remote-b"),
    ("next-a-3", 35.0, "remote-a"),
]
ECHO_DELAY_S = 0.06
ECHO_GAIN = 0.3


def room(rng) -> np.ndarray:
    """A small room: the direct sound, then 180 ms of decaying reflections."""
    length = int(0.18 * RATE)
    tail = rng.standard_normal(length) * np.exp(-np.arange(length) / (0.04 * RATE)) * 0.25
    tail[0] = 1.0
    return tail.astype(np.float32)


def build(speech: Path, out: Path, headphones: bool = False, second: bool = False) -> dict:
    global PLAN
    PLAN = SECOND if second else PLAN
    rng = np.random.default_rng(11)
    texts = {item["file"]: item["text"] for item in json.loads((speech / "lines.json").read_text(encoding="utf-8-sig"))}
    clips = {}
    for name, _, _ in PLAN:
        data, rate = sf.read(str(speech / f"{name}.wav"), dtype="float32")
        assert rate == RATE, rate
        clips[name] = data
    total = int(max(start * RATE + len(clips[name]) for name, start, _ in PLAN) + 1.5 * RATE)
    system = np.zeros(total, dtype=np.float32)
    owner = np.zeros(total, dtype=np.float32)
    lines = []
    for name, start, who in PLAN:
        at = int(start * RATE)
        target = owner if who == "owner" else system
        target[at : at + len(clips[name])] += clips[name] * 0.8
        lines.append(
            {"who": who, "start": start, "end": round(start + len(clips[name]) / RATE, 2), "text": texts[name]}
        )
    mic = owner.copy()
    if not headphones:
        echo = np.convolve(system, room(rng))[:total] * ECHO_GAIN
        delay = int(ECHO_DELAY_S * RATE)
        mic[delay:] += echo[: total - delay]
    mic += rng.standard_normal(total).astype(np.float32) * 0.0015  # room noise
    out.mkdir(parents=True, exist_ok=True)
    sf.write(str(out / "mic.wav"), np.clip(mic, -1, 1), RATE, subtype="PCM_16")
    # The loopback device of a PC delivers 48 kHz stereo.
    x = np.arange(0, total, RATE / 48000.0)
    up = np.interp(x, np.arange(total), system).astype(np.float32)
    sf.write(str(out / "system.wav"), np.stack([up, up], axis=1), 48000, subtype="PCM_16")
    meeting = {
        "seconds": round(total / RATE, 2),
        "headphones": headphones,
        "lines": lines,
        "echoDelayMs": 0 if headphones else int(ECHO_DELAY_S * 1000),
    }
    (out / "meeting.json").write_text(json.dumps(meeting, indent=1), encoding="utf-8")
    return meeting


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    info = build(Path(args[0]), Path(args[1]), "--headphones" in sys.argv, "--second" in sys.argv)
    print(json.dumps({"seconds": info["seconds"], "lines": len(info["lines"])}))
