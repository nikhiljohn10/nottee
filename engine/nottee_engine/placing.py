"""Whose line is it? The turns say who speaks when, but in quick talk they are
rough: a short answer goes to the wrong person, or two people are found in the
same place. So a short line is also compared with the voices themselves."""

from __future__ import annotations

import numpy as np

from .common import TARGET_RATE

# Measured on 30 December 2026 on the words of 116 lines of two podcasts that the
# owner had corrected (see docs/PLAN-v2.md). CLEAR from 0.20 to 0.25 gave the best
# result in both; below 0.15 right lines were given away, above 0.3 wrong ones stayed.
SHORT_S = 2.5  # only a line up to this long can be given to somebody else
LEAST_S = 0.6  # a shorter line is heard with what is around it
TURN_WEIGHT = 0.1  # what the turns say counts this much next to the voice
CLEAR = 0.22  # the voice must be this much nearer to somebody else
DOUBT = 0.08  # a line whose two nearest people are closer than this is marked
PROFILE_S = 3.0  # a profile is made from pieces up to this long ...
PROFILE_PIECES = 30  # ... and at most this many of them


def profiles(audio: np.ndarray, turns: list[dict], embed) -> dict[int, np.ndarray]:
    """One voice for each speaker, from where nobody else speaks. A speaker
    who is never heard alone for 0.6 seconds has none."""
    out = {}
    for who in sorted({t["speaker"] for t in turns}):
        others = [t for t in turns if t["speaker"] != who]
        alone: list[tuple[float, float]] = []
        for turn in turns:
            if turn["speaker"] != who:
                continue
            free = [(turn["start"], turn["end"])]
            for other in others:
                if other["start"] >= turn["end"] or other["end"] <= turn["start"]:
                    continue
                free = [
                    part
                    for a, b in free
                    for part in ((a, min(b, other["start"])), (max(a, other["end"]), b))
                    if part[1] - part[0] >= LEAST_S
                ]
            alone += free
        vectors = []
        for a, b in sorted(alone, key=lambda p: p[0] - p[1]):
            while b - a >= LEAST_S and len(vectors) < PROFILE_PIECES:
                end = min(b, a + PROFILE_S)
                vector = embed(audio[int(a * TARGET_RATE) : int(end * TARGET_RATE)])
                if vector is not None:
                    vectors.append(vector)
                a = end
        if vectors:
            middle = np.mean(vectors, axis=0)
            out[who] = middle / max(float(np.linalg.norm(middle)), 1e-9)
    return out


def _share(turns: list[dict], who: int, start: float, end: float) -> float:
    end = max(end, start + 0.05)
    inside = sum(max(0.0, min(t["end"], end) - max(t["start"], start)) for t in turns if t["speaker"] == who)
    return min(1.0, inside / (end - start))


def place(audio: np.ndarray, turns: list[dict], lines: list[dict], embed, progress=None) -> list[dict]:
    """The lines, with a short one given to whom it sounds like, and `unsure`
    on those that could as well be somebody else's."""
    if len({t["speaker"] for t in turns}) < 2:
        return lines
    known = profiles(audio, turns, embed)
    if len(known) < 2:
        return lines
    people = list(known)
    voices = np.stack([known[p] for p in people])
    out = []
    for index, line in enumerate(lines):
        if progress and index % 20 == 0:
            progress(index / len(lines))
        length = line["end"] - line["start"]
        if line.get("cluster") not in known or length > SHORT_S:
            out.append(line)
            continue
        middle, half = (line["start"] + line["end"]) / 2, max(length, LEAST_S) / 2
        first = max(0, int((middle - half) * TARGET_RATE))
        vector = embed(audio[first : int((middle + half) * TARGET_RATE)])
        if vector is None:
            out.append({**line, "unsure": True})
            continue
        score = voices @ vector + TURN_WEIGHT * np.array([_share(turns, p, line["start"], line["end"]) for p in people])
        now, best = people.index(line["cluster"]), int(np.argmax(score))
        chosen = best if score[best] - score[now] >= CLEAR else now
        lead = float(score[chosen] - np.max(np.delete(score, chosen)))
        line = {**line, "cluster": people[chosen]}
        if lead < DOUBT:
            line["unsure"] = True
        out.append(line)
    return out
