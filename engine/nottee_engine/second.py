"""The second pass: the parts of the computer's sound where somebody speaks and
Whisper wrote nothing are heard again.

Whisper often writes a believable sentence where it understands nothing. So a
part is heard twice, once alone and once with the sound around it, and its words
are added only when both answers say nearly the same. Otherwise the answers are
kept as suggestions, which the window shows in "Edit transcript".

It also runs for one part that the owner selected:

    python -m nottee_engine.second   (what to do comes as JSON on standard input)

    {"dir": audio folder, "track": "system" or "mic", "start": s, "end": s, "model", "task", "language", "hints"}
"""

from __future__ import annotations

import difflib
import json
import re
import sys
import traceback
from pathlib import Path

import numpy as np

from .audio_io import read_mono16k, track_path
from .common import TARGET_RATE, log
from .echo import remove_echo
from .transcriber import Transcriber, respell

LEAST_S = 0.7  # a shorter part without words is not worth a look
BESIDE_S = 0.25  # this near to a word counts as said by it
EDGE_S = 0.2  # a part alone is heard with this much more at both ends
AROUND_S = 4.0  # and the second time with this much
ECHO_S = 120.0  # so much at both ends is enough to find the echo in the microphone
MOST = 400  # parts in one recording; the longest ones come first

# Measured on 31 December 2026 on the 70 skipped parts of three podcasts (English and
# Malayalam, model medium): 10 parts pass, with 82 words, and large-v3 heard nearly the
# same words in all 10. From 0.5 on 12 pass, and 2 of those were doubtful.
SAME = 0.7
LEAST_WORDS = 3

GRID = 20  # steps for each second


def skipped(turns: list[dict], lines: list[dict]) -> list[tuple[float, float]]:
    """Where somebody speaks (the turns) and no word of the lines is near."""
    if not turns:
        return []
    size = int(max(t["end"] for t in turns) * GRID) + 2
    open_ = np.zeros(size, dtype=bool)
    for turn in turns:
        open_[int(turn["start"] * GRID) : int(turn["end"] * GRID)] = True
    for line in lines:
        for word in line.get("words") or [line]:
            open_[max(0, int((word["start"] - BESIDE_S) * GRID)) : max(0, int((word["end"] + BESIDE_S) * GRID))] = False
    edges = np.flatnonzero(np.diff(np.concatenate(([False], open_, [False])).astype(np.int8)))
    found = [(a / GRID, b / GRID) for a, b in zip(edges[::2], edges[1::2], strict=True) if b - a >= LEAST_S * GRID]
    return sorted(sorted(found, key=lambda p: p[0] - p[1])[:MOST])


def _plain(words: list[dict]) -> list[str]:
    return [w for w in (re.sub(r"[\W_]+", "", word["word"].lower()) for word in words) if w]


def alike(a: list[dict], b: list[dict]) -> float:
    a, b = _plain(a), _plain(b)
    return difflib.SequenceMatcher(None, a, b, autojunk=False).ratio() if a and b else 0.0


def sure(alone: list[dict], around: list[dict]) -> bool:
    return min(len(_plain(alone)), len(_plain(around))) >= LEAST_WORDS and alike(alone, around) >= SAME


def text_of(words: list[dict]) -> str:
    return re.sub(r"\s+", " ", "".join(w["word"] for w in words)).strip()


def listen(audio: np.ndarray, start: float, end: float, hear) -> list[list[dict]]:
    """Both answers for one part, as words with their times in the recording."""

    def words(low: float, high: float) -> list[dict]:
        low = max(0.0, low)
        piece = audio[int(low * TARGET_RATE) : int(high * TARGET_RATE)]
        if len(piece) < TARGET_RATE // 10:
            return []
        out = []
        for word in hear(piece):
            a = min(end, max(start, low + word["start"]))
            b = min(end, max(a, low + word["end"]))
            middle = low + (word["start"] + word["end"]) / 2
            if start - 0.15 <= middle <= end + 0.15:
                out.append({"start": round(a, 2), "end": round(b, 2), "word": word["word"]})
        return out

    return [words(start - EDGE_S, end + EDGE_S), words(start - AROUND_S, end + AROUND_S)]


def options(answers: list[list[dict]]) -> list[dict]:
    """The answers worth showing: not empty, and not the same one twice."""
    out: list[dict] = []
    for words in answers:
        text = text_of(words)
        if _plain(words) and all(alike(words, one["words"]) < 1.0 for one in out):
            out.append({"text": text, "words": words})
    return out


def run(audio: np.ndarray, turns: list[dict], lines: list[dict], hear, hints: str = "", progress=None) -> tuple:
    """(lines to add, parts that stay open with what was heard there)."""
    parts = skipped(turns, lines)
    added, missed = [], []
    for index, (start, end) in enumerate(parts):
        if progress:
            progress(index, len(parts))
        alone, around = listen(audio, start, end, hear)
        if sure(alone, around):
            line = {"start": alone[0]["start"], "end": alone[-1]["end"], "text": text_of(alone), "words": alone}
            added.append({**line, "second": True})
        else:
            found = options([alone, around])
            if found:
                missed.append({"start": round(start, 2), "end": round(end, 2), "options": found})
    respell(added, hints)
    for part in missed:
        respell(part["options"], hints)
    return added, missed


def without_echo(audio: np.ndarray, folder: Path, start: float, end: float) -> np.ndarray:
    """The microphone without the loudspeakers near one part, as the
    transcription hears it (pipeline.py)."""
    path = track_path(folder, "system")
    if path is None:
        return audio
    low = int(max(0.0, start - ECHO_S) * TARGET_RATE)
    high = int((end + ECHO_S) * TARGET_RATE)
    audio = audio.copy()
    cleaned, _ = remove_echo(audio[low:high], read_mono16k(path)[low:high])
    audio[low : low + len(cleaned)] = cleaned
    return audio


def make(spec: dict) -> dict:
    mine = spec.get("track") == "mic"
    path = track_path(Path(spec["dir"]), "mic" if mine else "system")
    if path is None:
        what = "your microphone" if mine else "the computer's sound"
        raise ValueError(f"This meeting has no recording of {what}.")
    audio = read_mono16k(path)
    start = max(0.0, float(spec["start"]))
    end = min(len(audio) / TARGET_RATE, float(spec["end"]))
    if end - start < 0.2:
        raise ValueError("Select a longer part.")
    if mine:
        audio = without_echo(audio, Path(spec["dir"]), start, end)
    whisper = Transcriber(str(spec.get("model") or "medium"), str(spec.get("computeType") or "int8"))
    language = None if spec.get("language") in (None, "", "auto") else str(spec["language"])
    task = "transcribe" if spec.get("task") == "transcribe" else "translate"
    answers = listen(audio, start, end, lambda piece: whisper.hear(piece, language, task))
    found = options(answers)
    respell(found, str(spec.get("hints") or ""))
    return {"ok": True, "options": found, "sure": sure(*answers)}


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
