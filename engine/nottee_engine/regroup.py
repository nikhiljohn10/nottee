"""Sorts the voices of a transcribed meeting anew, without Whisper: the owner
said how many people spoke. Runs as a job of the engine, in its own process
(python -m nottee_engine.regroup job.json).

The hub leaves the meeting's turns and the lines of the others in regroup.json
in the audio folder. The words are not changed; only who said them, and where a
line is cut because the speaker changes. A line the owner checked is never cut
or joined.
"""

from __future__ import annotations

import json
import sys
import traceback
from pathlib import Path

from .audio_io import read_mono16k, track_path
from .common import log, read_json, write_json_atomic
from .people import People
from .pipeline import _signs_of_life, _test_hang, emit, save_clusters, speaker_groups, split_by_speaker, stored_turns
from .speakers import Speakers

INPUT = "regroup.json"


def whole_turns(turns: list[dict]) -> list[dict]:
    """The turns as the splitter gave them: pieces that an earlier grouping cut
    are put together again. Other turns that touch stay apart: the border
    between them is one that the splitter heard."""
    out: list[dict] = []
    for turn in sorted(turns, key=lambda t: t["start"]):
        if out and turn.get("cut") and abs(turn["start"] - out[-1]["end"]) < 0.02:
            out[-1]["end"] = turn["end"]
        else:
            out.append({"start": float(turn["start"]), "end": float(turn["end"]), "speaker": 0})
    return out


def whole_lines(lines: list[dict]) -> list[dict]:
    """Pieces of one line of Whisper's, put together again."""
    out: list[dict] = []
    for line in lines:
        last = out[-1] if out else None
        if (
            last is not None
            and line.get("whole") is not None
            and last.get("whole") == line["whole"]
            and not last.get("checked")
            and not line.get("checked")
        ):
            last["end"] = line["end"]
            last["text"] = f"{last['text']} {line['text']}".strip()
            last["words"] = (last.get("words") or []) + (line.get("words") or [])
        else:
            out.append(dict(line))
    return out


def new_lines(lines: list[dict], turns: list[dict]) -> list[dict]:
    out = []
    for line in whole_lines(lines):
        if line.get("checked"):
            who = split_by_speaker({**line, "words": []}, turns)[0]["cluster"]
            out.append({**line, "cluster": who})
        else:
            kept = {"whole": line.get("whole"), **({"second": True} if line.get("second") else {})}
            out += [{**part, **kept} for part in split_by_speaker(line, turns)]
    return out


def process(job: dict) -> dict:
    folder = Path(job["dir"])
    given = read_json(folder / INPUT, None)
    path = track_path(folder, "system")
    if path is None or not given:
        raise RuntimeError("This meeting has no recording of the computer's sound.")
    emit(0.02, "Reading the recording")
    audio = read_mono16k(path)
    speakers = Speakers()
    turns = whole_turns(given["turns"])
    if not turns:
        emit(0.05, "Finding out who spoke when")
        turns = speakers.diarize(audio, progress=lambda p: emit(0.05 + 0.4 * p, "Finding out who spoke when"))
    emit(0.45, "Grouping the voices")
    turns = speakers.group(audio, turns, job.get("speakers"), lambda p: emit(0.45 + 0.4 * p, "Grouping the voices"))
    emit(0.86, "Taking voice samples")
    samples = speakers.cluster_samples(audio, turns)
    emit(0.90, "Listening to the short lines")
    segments = speakers.place(
        audio, turns, new_lines(given["lines"], turns), lambda p: emit(0.90 + 0.05 * p, "Listening to the short lines")
    )
    emit(0.95, "Comparing voices with the people you named")
    save_clusters(folder, samples)
    people = People(Path(job["peopleDir"])) if job.get("peopleDir") else None
    result = {
        "ok": True,
        "segments": segments,
        "clusters": speaker_groups(folder, segments, turns, samples, people),
        "turns": stored_turns(turns),
    }
    write_json_atomic(folder / "result.json", result)
    return result


def main() -> int:
    job = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    folder = Path(job["dir"])
    _signs_of_life()
    try:
        _test_hang(folder)
        process(job)
    except Exception as error:
        log(traceback.format_exc())
        write_json_atomic(folder / "result.json", {"ok": False, "error": f"{type(error).__name__}: {error}"})
        print(json.dumps({"error": f"{type(error).__name__}: {error}"}), flush=True)
        return 1
    finally:
        (folder / INPUT).unlink(missing_ok=True)
    try:
        emit(1.0, "Done")
    except (OSError, ValueError):
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
