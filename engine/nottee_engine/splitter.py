"""Cuts the recording of one meeting into the recordings of several.

    python -m nottee_engine.splitter   (what to do comes as JSON on standard input)

    {"dir": audio folder, "parts": [{"dir": new folder, "start": s, "end": s}]}

The folder that is read is never changed. Each part gets both tracks without
loss (tracks.py), its waveform data, the voice samples of its speakers and the
note of when the call was joined. Every file is read back before the answer
says that it is there. The process is its own: a long recording is
large, and the process that records must not suffer from it.
"""

from __future__ import annotations

import json
import sys
import traceback
from pathlib import Path

import numpy as np

from .audio_io import track_path
from .common import TARGET_RATE, log, read_json, write_json_atomic
from .recorder import TRACKS
from .tracks import PEAKS_PER_SECOND, check, cut_opus, read_blocks, silence, write_flac


def _cut(source: Path, folder: Path, name: str, start: float, end: float) -> tuple[str, list[int]]:
    """One track of one part: the name of its file and its waveform."""
    want = round(end * TARGET_RATE) - round(start * TARGET_RATE)
    if source.suffix == ".opus":
        target = folder / f"{name}.opus"
        try:
            cut_opus(source, target, start, end)
            frames, _, peaks = check(target)
            if abs(frames - want) <= TARGET_RATE // 10:
                return target.name, peaks
            log(f"{name}: the copy has {frames} samples instead of {want}")
        except Exception as error:
            log(f"{name}: the packets could not be copied ({type(error).__name__}: {error})")
        target.unlink(missing_ok=True)  # as a lossless file then
    target = folder / f"{name}.flac"

    def blocks():
        length = 0
        for data in read_blocks(source, round(start * TARGET_RATE), want):
            length += len(data)
            yield data
        # Both tracks of a part have one length, so that a position means the
        # same moment in each of them.
        yield from silence(want - length)

    # The strongest setting: 1.5 to 2% smaller, and there is time here.
    return target.name, write_flac(target, blocks(), level=1.0)[1]


def _samples(source: Path, folder: Path, start: float, end: float) -> dict[str, int]:
    """The voice samples that lie in this part, with their times moved."""
    refs = read_json(source / "clusters.json", None)
    if refs is None:
        return {}
    arrays = {}
    if (source / "clusters.npz").is_file():
        with np.load(source / "clusters.npz", allow_pickle=False) as data:
            arrays = {key: data[key] for key in data.files}
    kept_arrays, kept_refs = {}, {}
    for key, items in refs.items():
        inside = [i for i, r in enumerate(items) if start <= (r["start"] + r["end"]) / 2 < end]
        if not inside:
            continue
        kept_refs[key] = [
            {
                "start": round(max(0.0, items[i]["start"] - start), 3),
                "end": round(min(end, items[i]["end"]) - start, 3),
            }
            for i in inside
        ]
        voices = arrays.get(f"c{key}")
        if voices is not None:
            kept_arrays[f"c{key}"] = voices[[i for i in inside if i < len(voices)]]
    if kept_arrays:
        np.savez(folder / "clusters.npz", **kept_arrays)
    write_json_atomic(folder / "clusters.json", kept_refs)
    return {key: len(items) for key, items in kept_refs.items()}


def split(spec: dict) -> dict:
    source = Path(spec["dir"])
    parts = [{**p, "dir": Path(p["dir"]), "tracks": {}, "peaks": {}} for p in spec["parts"]]
    for part in parts:
        part["dir"].mkdir(parents=True, exist_ok=False)
        for name in TRACKS:
            path = track_path(source, name)
            if path is not None:
                file, peaks = _cut(path, part["dir"], name, part["start"], part["end"])
                part["tracks"][name], part["peaks"][name] = file, peaks
    if not parts[0]["tracks"]:
        raise ValueError("This meeting has no recording.")
    joined = (read_json(source / "recording.json", {}) or {}).get("parts") or []
    out = []
    for part in parts:
        folder, start, end = part["dir"], float(part["start"]), float(part["end"])
        write_json_atomic(folder / "peaks.json", {"perSecond": PEAKS_PER_SECOND, "max": 255, **part["peaks"]})
        offsets = [0.0] + [round(p["offsetS"] - start, 3) for p in joined if start + 0.1 < float(p["offsetS"]) < end]
        meta = {
            "startedAt": part.get("startedAt", ""),
            "parts": [{"part": i + 1, "offsetS": offset} for i, offset in enumerate(offsets)],
            "recordedS": round(end - start, 3),
        }
        write_json_atomic(folder / "recording.json", meta)
        out.append(
            {
                "tracks": part["tracks"],
                "durationMs": round((end - start) * 1000),
                "samples": _samples(source, folder, start, end),
            }
        )
    return {"ok": True, "parts": out}


def main() -> int:
    try:
        result = split(json.loads(sys.stdin.buffer.read().decode("utf-8")))
    except Exception as error:
        log(traceback.format_exc())
        print(json.dumps({"ok": False, "error": str(error) or type(error).__name__}), flush=True)
        return 1
    print(json.dumps(result), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
