"""Finds the stretches of a track where two people talk at once.

The model that splits the speakers (pyannote segmentation 3.0) says for every
17 milliseconds whether nobody, one person or two people speak. The splitter
keeps only "who", so this module asks the model directly for "two at once".
It marks time; it does not separate the voices and changes no audio.

Used by the transcription pipeline, and on its own for a meeting that was
transcribed before this existed:
    python -m nottee_engine.overlap <audio folder>
which prints the result as one line of JSON and writes nothing. It is its own
process for the same reason as the pipeline: the work stays out of the
process that records.
"""

from __future__ import annotations

import json
import sys
import traceback
from pathlib import Path

import numpy as np

from .common import TARGET_RATE, log, segmentation_model, stub_mode

WINDOW = 160000  # samples the model looks at in one go: 10 seconds
SHIFT = 270  # samples between two answers of the model: about 17 ms
FIRST_PAIR = 4  # classes 0 nobody, 1-3 one speaker, 4-6 two speakers
MIN_S = 0.25  # a shorter stretch is not reported
JOIN_S = 0.15  # stretches closer together than this are one
BATCH = 16


def stretches(two: np.ndarray, frame_s: float, min_s: float = MIN_S, join_s: float = JOIN_S) -> list[dict]:
    """[{start, end}] in seconds for the runs of true values in `two`: runs
    with a short gap between them joined, short ones left out."""
    flags = np.concatenate(([0], np.asarray(two, dtype=np.int8), [0]))
    edges = np.flatnonzero(np.diff(flags))
    runs = [[a * frame_s, b * frame_s] for a, b in zip(edges[::2], edges[1::2], strict=True)]
    joined: list[list[float]] = []
    for run in runs:
        if joined and run[0] - joined[-1][1] < join_s:
            joined[-1][1] = run[1]
        else:
            joined.append(run)
    return [{"start": round(a, 2), "end": round(b, 2)} for a, b in joined if b - a >= min_s]


def frame_classes(audio: np.ndarray, run, window: int = WINDOW, shift: int = SHIFT, progress=None) -> np.ndarray:
    """The model's answer for every frame of the track. `run(x)` takes windows
    [n, 1, window] and gives scores [n, frames, classes]. Windows overlap by
    half, and the middle half of each is used, where the model has sound on
    both sides; the very first and the very last window are used to their edge."""
    total = len(audio)
    hop = window // 2
    out = np.zeros(total // shift + window // shift + 2, dtype=np.int8)
    starts = list(range(0, max(1, total - window + hop), hop))
    for first in range(0, len(starts), BATCH):
        chunk = starts[first : first + BATCH]
        x = np.zeros((len(chunk), 1, window), dtype=np.float32)
        for row, start in enumerate(chunk):
            piece = audio[start : start + window]
            x[row, 0, : len(piece)] = piece
        classes = np.asarray(run(x)).argmax(axis=2)
        frames = classes.shape[1]
        for row, start in enumerate(chunk):
            low = 0 if start == 0 else frames // 4
            high = frames if start + window >= total else (3 * frames) // 4
            at = int(round(start / shift))
            out[at + low : at + high] = classes[row, low:high]
        if progress:
            progress(min(1.0, (first + len(chunk)) / len(starts)))
    return out[: total // shift]


def _stub(audio: np.ndarray) -> list[dict]:
    """Stand-in for tests, without the model: the middle of the second
    stretch of sound counts as two voices."""
    from .transcriber import speech_regions

    regions = speech_regions(audio)
    if len(regions) < 2:
        return []
    start, end = regions[1]
    middle = (start + end) / 2
    return [{"start": round(max(start, middle - 0.4), 2), "end": round(min(end, middle + 0.4), 2)}]


def two_voices(audio: np.ndarray, progress=None) -> list[dict]:
    """Where two people talk at once on this track: [{start, end}] in seconds."""
    if stub_mode():
        return _stub(audio)
    import onnxruntime as ort

    from .speakers import _threads

    options = ort.SessionOptions()
    options.intra_op_num_threads = _threads()
    session = ort.InferenceSession(str(segmentation_model()), sess_options=options, providers=["CPUExecutionProvider"])
    meta = session.get_modelmeta().custom_metadata_map
    window = int(meta.get("window_size") or WINDOW)
    shift = int(meta.get("receptive_field_shift") or SHIFT)
    name = session.get_inputs()[0].name
    classes = frame_classes(audio, lambda x: session.run(None, {name: x})[0], window, shift, progress)
    return stretches(classes >= FIRST_PAIR, shift / TARGET_RATE)


def main() -> int:
    from .audio_io import read_mono16k, track_path

    folder = Path(sys.argv[1])
    try:
        path = track_path(folder, "system")
        if path is None:
            raise RuntimeError("This meeting has no recording of the computer's sound.")
        result = {"ok": True, "overlaps": two_voices(read_mono16k(path))}
    except Exception as error:
        log(traceback.format_exc())
        print(json.dumps({"ok": False, "error": f"{type(error).__name__}: {error}"}), flush=True)
        return 1
    print(json.dumps(result), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
