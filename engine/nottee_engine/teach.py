"""The owner said who speaks in a stretch of a recording: the voice samples of
that meeting's speakers follow.

    python -m nottee_engine.teach   (what to do comes as JSON on standard input)

    {"dir": audio folder, "to": speaker group or null for nobody, "spans": [{"start", "end"}],
     "overlaps": [{"start", "end"}]}

The stretch gives a sample to the speaker it belongs to, unless it is too short
or two people talk in it. A sample of somebody else that holds the stretch is
wrong now: what is left of it on either side is listened to again. It is a
process of its own, so that the process that records is not slowed down.
"""

from __future__ import annotations

import json
import os
import sys
import traceback
from pathlib import Path

import numpy as np

from .audio_io import read_mono16k, track_path
from .common import TARGET_RATE, log, read_json, write_json_atomic
from .speakers import MAX_SAMPLES_PER_CLUSTER, SAMPLE_MAX_S, SAMPLE_MIN_S, Speakers

LEARN_S = 1.0  # a shorter stretch says too little about a voice
FIRST_S = 0.6  # enough for a speaker of whom nothing else is known
TOUCH_S = 0.1  # a sample that shares less than this with the stretch stays


def without(span: tuple[float, float], others: list[dict]) -> list[tuple[float, float]]:
    """What is left of a stretch when others are taken out of it."""
    free = [span]
    for other in others:
        a, b = float(other["start"]), float(other["end"])
        free = [part for s, e in free for part in ((s, min(e, a)), (max(s, b), e)) if part[1] > part[0]]
    return free


def teach(audio: np.ndarray, samples: dict[int, list[dict]], spec: dict, embed) -> dict[int, list[dict]]:
    """The samples of every speaker after the owner's word. `samples` is
    { group: [{start, end, embedding, given?}] }."""
    to = None if spec["to"] is None else int(spec["to"])
    spans = [{"start": float(s["start"]), "end": float(s["end"])} for s in spec["spans"]]

    def hear(start: float, end: float) -> np.ndarray | None:
        return embed(audio[int(start * TARGET_RATE) : int(end * TARGET_RATE)])

    out: dict[int, list[dict]] = {}
    for group, items in samples.items():
        kept = []
        for sample in items:
            shared = sum(max(0.0, min(sample["end"], s["end"]) - max(sample["start"], s["start"])) for s in spans)
            if shared < TOUCH_S:
                kept.append(sample)
            elif group != to:
                for start, end in without((sample["start"], sample["end"]), spans):
                    vector = hear(start, end) if end - start >= SAMPLE_MIN_S else None
                    if vector is not None:
                        kept.append({**sample, "start": round(start, 2), "end": round(end, 2), "embedding": vector})
            elif not any(s["start"] <= sample["start"] and s["end"] >= sample["end"] for s in spans):
                kept.append(sample)
        out[group] = kept
    if to is None:
        return {group: items for group, items in out.items() if items}

    own = out.get(to, [])
    alone = [part for s in spans for part in without((s["start"], s["end"]), spec.get("overlaps") or [])]
    for start, end in sorted(alone, key=lambda p: p[0] - p[1]):
        if end - start < (LEARN_S if own else FIRST_S):
            continue
        end = min(end, start + SAMPLE_MAX_S)
        vector = hear(start, end)
        if vector is not None:
            own.append({"start": round(start, 2), "end": round(end, 2), "embedding": vector, "given": True})
    # Full: what the owner said counts more than what nottee found, and a long
    # sample more than a short one.
    own = sorted(own, key=lambda s: (not s.get("given"), s["start"] - s["end"]))[: 2 * MAX_SAMPLES_PER_CLUSTER]
    out[to] = own
    return {group: items for group, items in out.items() if items}


def load(folder: Path) -> dict[int, list[dict]]:
    path = folder / "clusters.npz"
    refs = read_json(folder / "clusters.json", {}) or {}
    if not path.is_file():
        return {}
    with np.load(path, allow_pickle=False) as data:
        return {
            int(key): [{**ref, "embedding": row} for ref, row in zip(items, data[f"c{key}"], strict=False)]
            for key, items in refs.items()
            if f"c{key}" in data.files
        }


def save(folder: Path, samples: dict[int, list[dict]]) -> None:
    """Both files complete, or as they were."""
    path = folder / "clusters.npz"
    refs = {str(k): [{n: v for n, v in s.items() if n != "embedding"} for s in items] for k, items in samples.items()}
    if samples:
        tmp = path.with_name("clusters.tmp.npz")
        np.savez(tmp, **{f"c{k}": np.stack([s["embedding"] for s in items]) for k, items in samples.items()})
        os.replace(tmp, path)
    else:
        path.unlink(missing_ok=True)
    write_json_atomic(folder / "clusters.json", refs)


def make(spec: dict) -> dict:
    folder = Path(spec["dir"])
    path = track_path(folder, "system")
    if path is None:
        raise ValueError("This meeting has no recording of the computer's sound.")
    before = load(folder)
    after = teach(read_mono16k(path), before, spec, Speakers().embed)
    places = {k: [(s["start"], s["end"]) for s in items] for k, items in before.items()}
    changed = [k for k in {*before, *after} if places.get(k) != [(s["start"], s["end"]) for s in after.get(k, [])]]
    if changed:
        save(folder, after)
    to = spec["to"]
    had = set(places.get(to, []))
    return {
        "ok": True,
        "changed": sorted(changed),
        "samples": {str(k): len(v) for k, v in after.items()},
        "learned": sum(1 for s in after.get(to, []) if (s["start"], s["end"]) not in had),
    }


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
