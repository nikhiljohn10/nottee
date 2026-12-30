"""Who is who on the track of the others: one voice embedding for every second
of speech, put into groups by spectral clustering. Numpy only."""

from __future__ import annotations

import numpy as np

WINDOW_S = 3.0  # one voice embedding describes this much speech ...
HOP_S = 1.0  # ... and there is one for every second of it
SHORT_S = 1.2  # less than this gives no usable embedding
MOST_WINDOWS = 3600  # a longer meeting gets its windows further apart
MOST_COMPARED = 2000  # the groups are made from this many, the rest join the nearest
# Share of all windows each one is compared with. Measured on 30 December 2026
# on two podcasts (3 and 6 people), settings from 0.05 to 0.25: with the number
# given, 0.2 put 98% of the checked seconds in the right voice in both; below
# 0.12 the six people fell to 73%. For finding the number, 0.2 was too much:
# in one of them it then found 2 people instead of 3.
NEAREST = 0.12
NEAREST_GIVEN = 0.2
MOST_PEOPLE = 20


def windows(turns: list[dict]) -> list[tuple[float, float, float, int]]:
    """(start, end, centre, index of the turn), never across two turns."""
    speech = sum(max(0.0, t["end"] - t["start"]) for t in turns)
    hop = max(HOP_S, speech / MOST_WINDOWS)
    out = []
    for index, turn in enumerate(turns):
        at = turn["start"]
        while at + SHORT_S <= turn["end"]:
            centre = at + min(hop, turn["end"] - at) / 2
            start = max(turn["start"], centre - WINDOW_S / 2)
            end = min(turn["end"], start + WINDOW_S)
            out.append((max(turn["start"], min(start, end - WINDOW_S)), end, centre, index))
            at += hop
    return out


def _unit(rows: np.ndarray) -> np.ndarray:
    return rows / np.maximum(np.linalg.norm(rows, axis=1, keepdims=True), 1e-9)


def _spectrum(vectors: np.ndarray, nearest: float) -> tuple[np.ndarray, np.ndarray]:
    sim = vectors @ vectors.T
    count = len(vectors)
    near = np.where(sim >= np.quantile(sim, 1 - nearest, axis=1, keepdims=True), sim, 0.0)
    near = np.maximum((near + near.T) / 2, 0.0)
    weight = np.maximum(near.sum(axis=1), 1e-9)
    return np.linalg.eigh(np.eye(count) - near / np.sqrt(weight[:, None] * weight[None]))


def _k_means(points: np.ndarray, count: int) -> np.ndarray:
    points = _unit(points)
    best_fit, best = -np.inf, np.zeros(len(points), dtype=int)
    for seed in range(20):
        rng = np.random.default_rng(seed)
        centres = points[rng.choice(len(points), count, replace=False)]
        for _ in range(60):
            labels = np.argmax(points @ centres.T, axis=1)
            new = np.stack(
                [
                    points[labels == k].mean(axis=0) if (labels == k).any() else points[rng.integers(len(points))]
                    for k in range(count)
                ]
            )
            new = _unit(new)
            if np.allclose(new, centres):
                break
            centres = new
        fit = float((points * centres[labels]).sum())
        if fit > best_fit:
            best_fit, best = fit, labels
    return best


def centres_of(vectors: np.ndarray, labels: np.ndarray) -> np.ndarray:
    return _unit(np.stack([vectors[labels == k].mean(axis=0) for k in range(labels.max() + 1)]))


def guess(values: np.ndarray) -> int:
    """The number of groups the voices fall into by themselves (at least 2)."""
    steps = np.diff(values[: MOST_PEOPLE + 1])[1:]
    return int(np.argmax(steps)) + 2 if len(steps) else 1


def cluster(vectors: np.ndarray, count: int | None = None) -> np.ndarray:
    """A group number for each voice embedding; `count` groups when given."""
    vectors = _unit(np.asarray(vectors, dtype=np.float64))
    total = len(vectors)
    pick = np.arange(total)
    if total > MOST_COMPARED:
        pick = np.unique(np.linspace(0, total - 1, MOST_COMPARED).astype(int))
    values, axes = _spectrum(vectors[pick], NEAREST_GIVEN if count else NEAREST)
    k = min(count or guess(values), len(pick))
    if k < 2:
        return np.zeros(total, dtype=int)
    labels = _k_means(axes[:, :k], k)
    labels = np.unique(labels, return_inverse=True)[1]
    if len(pick) == total:
        return labels
    return np.argmax(vectors @ centres_of(vectors[pick], labels).T, axis=1)


# Two groups at least this alike are one voice. Measured on 30 December 2026 on
# two podcasts: one voice cut in two gave halves of 0.87 or more in most
# trials, two different people 0.78 or less in nine trials of ten. Only used
# when nottee has to find the number of people by itself.
ONE_VOICE = 0.80
FEWEST_WINDOWS = 40  # with less speech than this nothing can be said about the number


def find_groups(vectors: np.ndarray, least: int) -> np.ndarray | None:
    """Groups when nobody said how many people there are, or None when no more
    than `least` are found: then the grouping by turns is kept, which was
    measured on a real meeting. It never gives fewer people than that one."""
    if len(vectors) < FEWEST_WINDOWS:
        return None
    vectors = _unit(np.asarray(vectors, dtype=np.float64))
    labels = cluster(vectors)
    while labels.max() > 0:
        centres = centres_of(vectors, labels)
        sim = centres @ centres.T
        np.fill_diagonal(sim, -1.0)
        a, b = np.unravel_index(int(np.argmax(sim)), sim.shape)
        if sim[a, b] < ONE_VOICE:
            break
        labels = np.unique(np.where(labels == b, a, labels), return_inverse=True)[1]
    return labels if labels.max() + 1 > least else None


def cut_turns(turns: list[dict], places: list[tuple], labels) -> list[dict]:
    """The turns with their new speakers. A turn in which the voice changes is
    cut there; a turn too short for an embedding goes with the nearest one."""
    inside: dict[int, list[tuple[float, int]]] = {}
    for (_, _, centre, index), label in zip(places, labels, strict=True):
        inside.setdefault(index, []).append((centre, int(label)))
    out, open_turns = [], []
    for index, turn in enumerate(turns):
        marks = inside.get(index)
        if not marks:
            open_turns.append(dict(turn))
            continue
        # One second alone between two of another voice is no change of speaker.
        who = [m[1] for m in marks]
        for i in range(1, len(who) - 1):
            if who[i - 1] == who[i + 1] != who[i]:
                who[i] = who[i - 1]
        # Nor is one second at the edge of a longer turn.
        if len(who) > 2:
            who[0], who[-1] = who[1], who[-2]
        start, mark = turn["start"], {}
        for i in range(1, len(who)):
            if who[i] != who[i - 1]:
                border = (marks[i - 1][0] + marks[i][0]) / 2
                out.append({"start": start, "end": border, "speaker": who[i - 1], **mark})
                mark = {"cut": True}  # this piece goes on from the one before
                start = border
        out.append({"start": start, "end": turn["end"], "speaker": who[-1], **mark})
    settled = list(out)
    for turn in open_turns:
        if settled:
            near = min(settled, key=lambda t: max(turn["start"] - t["end"], t["start"] - turn["end"], 0.0))
            turn["speaker"] = near["speaker"]
        else:
            turn["speaker"] = 0
        out.append(turn)
    out.sort(key=lambda t: t["start"])
    numbers: dict[int, int] = {}
    for turn in out:
        turn["speaker"] = numbers.setdefault(turn["speaker"], len(numbers))
    return out
