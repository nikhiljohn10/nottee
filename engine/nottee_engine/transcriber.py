"""Whisper through faster-whisper / CTranslate2.

Task "translate" writes everything in English whatever was spoken; that is
the transcript the owner wants for meetings that mix English and Malayalam.
Task "transcribe" writes each language as spoken.
"""

from __future__ import annotations

import gc
import os
import re
import time

import numpy as np

from .common import (
    TARGET_RATE,
    add_nvidia_dll_dirs,
    log,
    memory_left_mib,
    nvidia_libraries_there,
    query_gpu,
    stub_mode,
    whisper_dir,
)

# A run that finds no memory waits this long for other programs to give some back
# before the processor takes over, and that at most this many times.
PATIENCE_S = float(os.environ.get("NOTTEE_MEMORY_WAIT_S") or 180)
MOST_WAITS = 3
SPARE_MIB = 700


NO_MEMORY = (
    "This PC had not enough free memory for the speech model. Close programs you do not need, "
    "then press Transcribe again. The recording is safe."
)


def out_of_memory(error: BaseException) -> bool:
    return isinstance(error, MemoryError) or "out of memory" in str(error).lower() or "bad allocation" in str(error)


class Transcriber:
    def __init__(self, model: str = "medium", compute_type: str = "int8"):
        self.model_name = model
        self.waits = 0
        self.on_processor = False
        self.tell = lambda text: None  # says on the page why it waits
        self.wanted_compute = compute_type
        self.model = None
        self.device = ""
        self.compute_type = ""
        self.notes: list[str] = []

    def load(self) -> None:
        """GPU with the wanted compute type, then GPU float32, then the CPU.
        Each fallback is recorded so the GUI can say what happened."""
        if self.model is not None or stub_mode():
            if stub_mode():
                self.device, self.compute_type = "stub", "stub"
            return
        add_nvidia_dll_dirs()
        from faster_whisper import WhisperModel

        path = whisper_dir(self.model_name)
        if not (path / "model.bin").is_file():
            raise RuntimeError(
                f"The Whisper model '{self.model_name}' is not in {path}. In Settings, under Engine and updates, press Download models."
            )
        attempts = [("cuda", self.wanted_compute)]
        if self.wanted_compute != "float32":
            attempts.append(("cuda", "float32"))
        if query_gpu() is None:  # no NVIDIA card: nothing went wrong, so no note
            attempts = []
        elif not nvidia_libraries_there():
            attempts = []
            self.notes.append(
                "This PC has an NVIDIA graphics card, but the engine was set up without it, so the processor "
                "wrote this. In Settings, under Engine and updates, press Repair engine to use the card."
            )
        if self.on_processor:
            attempts = []
        attempts.append(("cpu", "int8"))
        last = None
        for device, compute in attempts:
            try:
                started = time.perf_counter()
                self.model = WhisperModel(str(path), device=device, compute_type=compute, local_files_only=True)
                self.device = device
                self.compute_type = str(getattr(self.model.model, "compute_type", compute))
                log(
                    f"Whisper {self.model_name} loaded on {device} as {self.compute_type} "
                    f"in {time.perf_counter() - started:.1f} s"
                )
                if (device, compute) != attempts[0]:
                    self.notes.append(
                        f"Whisper could not start on {attempts[0][0]} with {attempts[0][1]} "
                        f"({last}); it runs on {device} with {compute} instead."
                    )
                return
            except Exception as error:
                last = f"{type(error).__name__}: {error}"
                log(f"Whisper failed on {device}/{compute}: {last}")
                # No memory: another compute type would need even more of it.
                if device == "cuda" and out_of_memory(error):
                    self._make_room()
                    self.load()
                    return
        if last and (last.startswith("MemoryError") or "out of memory" in last or "bad allocation" in last):
            raise RuntimeError(NO_MEMORY)
        raise RuntimeError(f"Whisper could not be loaded: {last}")

    def _needs_mib(self) -> tuple[int, int]:
        """What this model takes on the card and of the PC's memory. Measured on
        1 January 2027: medium 0.9 GB, large-v3 1.6 GB on the card."""
        try:
            size = (whisper_dir(self.model_name) / "model.bin").stat().st_size / (1024 * 1024)
        except OSError:
            size = 3000
        card = size * (2.0 if self.wanted_compute == "float32" else 0.55)
        return int(card + SPARE_MIB), int(size * 0.8 + 2 * SPARE_MIB)

    def _make_room(self) -> None:
        """The memory ran out, of the card or of the PC. Whisper's own is given
        back; then this waits until there is enough again. When that does not
        happen, or it happens again and again, the processor does the rest."""
        if self.model is not None:
            try:
                self.model.model.unload_model()
            except Exception as error:
                log(f"Whisper could not be unloaded: {error}")
        self.model = None
        gc.collect()
        self.waits += 1
        card, pc = self._needs_mib()
        until = time.monotonic() + PATIENCE_S
        while self.waits <= MOST_WAITS:
            time.sleep(min(3.0, max(0.1, PATIENCE_S / 10)))
            gpu, left = query_gpu(), memory_left_mib()
            free = gpu["memoryTotalMib"] - gpu["memoryUsedMib"] if gpu else 0
            if free >= card and (left is None or left >= pc):
                log(f"memory ran out; {free} MiB on the card and {left} MiB of the PC are free now: going on")
                return
            seconds = until - time.monotonic()
            if seconds <= 0:
                break
            what = "the graphics card" if free < card else "this PC"
            self.tell(
                f"Not enough free memory on {what}. Close programs you do not need; trying again for {int(seconds) + 1} s"
            )
        log(f"memory ran out {self.waits} times: the processor goes on (card needs {card} MiB, PC {pc} MiB)")
        self.on_processor = True
        self.notes.append(
            "The graphics card could not be used to the end, because the memory of this PC ran out. The processor "
            "did the rest, which takes much longer. Closing other programs before a transcription helps."
        )

    def _with_memory(self, work):
        """Runs `work`, and again after the memory ran out. It must keep what it
        has done so far by itself."""
        while True:
            self.load()
            try:
                return work()
            except Exception as error:
                if not out_of_memory(error):
                    raise
                if self.device != "cuda":
                    raise RuntimeError(NO_MEMORY) from error
                log(f"memory ran out while Whisper worked: {error}")
            # Outside of the handler, where the error no longer holds the model.
            self._make_room()

    def transcribe(
        self, audio: np.ndarray, language: str | None, task: str, progress=None, hints: str = ""
    ) -> tuple[list[dict], dict]:
        """audio: float32 mono at 16 kHz. Returns (segments, info). Each
        segment has start, end, text and words (with their own times).
        hints: names the owner wants spelled their way, separated by spaces.
        They are NOT given to Whisper: see respell()."""
        duration = len(audio) / TARGET_RATE
        if stub_mode():
            out = _stub_transcribe(audio, task)
            return out, {
                "language": language or "en",
                "languageProbability": 1.0,
                "duration": duration,
                "respelled": respell(out, hints),
            }
        out: list[dict] = []
        seen: list = []

        def work() -> None:
            # After the memory ran out: on from the end of the last line.
            done = out[-1]["end"] if out else 0.0
            segments, info = self.model.transcribe(
                audio[int(done * TARGET_RATE) :],
                task=task,
                language=language,
                multilingual=language is None,  # detect the language again for every segment
                beam_size=5,
                vad_filter=True,  # skip silence, where Whisper invents text
                condition_on_previous_text=False,  # no carry-over of earlier text
                word_timestamps=True,
                # No hotwords and no prompt: see respell() for what they cost.
            )
            if not seen:
                seen.append(info)
            for segment in segments:
                text = segment.text.strip()
                if progress and duration > 0:
                    progress(min(1.0, (done + segment.end) / duration))
                if not text:
                    continue
                words = [
                    {"start": round(done + float(w.start), 2), "end": round(done + float(w.end), 2), "word": w.word}
                    for w in (segment.words or [])
                ]
                out.append(
                    {
                        "start": round(done + float(segment.start), 2),
                        "end": round(done + float(segment.end), 2),
                        "text": text,
                        "words": words,
                    }
                )

        self._with_memory(work)
        info = seen[0]
        return out, {
            "language": info.language,
            "languageProbability": round(float(info.language_probability), 2),
            "duration": duration,
            "respelled": respell(out, hints),
        }

    def hear(self, audio: np.ndarray, language: str | None, task: str) -> list[dict]:
        """The words in one short part. Speech is known to be there, so nothing
        is left out as silence (second.py decides what to believe)."""
        if stub_mode():
            return [word for line in _stub_transcribe(audio, task) for word in line["words"]]

        def work() -> list[dict]:
            segments, _ = self.model.transcribe(
                audio,
                task=task,
                language=language,
                multilingual=language is None,
                beam_size=5,
                vad_filter=False,
                condition_on_previous_text=False,
                word_timestamps=True,
            )
            return [
                {"start": round(float(w.start), 2), "end": round(float(w.end), 2), "word": w.word}
                for segment in segments
                for w in (segment.words or [])
            ]

        return self._with_memory(work)


WORD = re.compile(r"[A-Za-z]+")
SENTENCE_END = ".?!"


def edit_distance(a: str, b: str, limit: int) -> int:
    """Letters to change, add or take away to get from a to b; anything
    above the limit is reported as limit + 1."""
    if abs(len(a) - len(b)) > limit:
        return limit + 1
    row = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        last, row[0] = row[0], i
        for j, y in enumerate(b, 1):
            last, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, last + (x != y))
        if min(row) > limit:
            return limit + 1
    return row[-1]


def spelling_for(word: str, names: dict[str, str]) -> str | None:
    """The hinted name this word is a near miss of, or None. Near: the same
    first letter and one letter different (two for names of seven letters
    or more). A word close to two names is left alone."""
    low = word.lower()
    if len(low) < 4 or low in names:
        return None
    best, found = 3, []
    for name in names:
        if name[0] != low[0]:
            continue
        limit = 2 if len(name) >= 7 else 1
        distance = edit_distance(low, name, limit)
        if distance > limit or distance > best:
            continue
        if distance < best:
            best, found = distance, []
        found.append(name)
    return names[found[0]] if len(found) == 1 else None


def respell(segments: list[dict], hints: str) -> dict[str, str]:
    """Writes names the way the owner does, after Whisper is done. Returns
    what was changed, as {"Arjoun": "Arjun"}.

    The names used to go to Whisper as `hotwords`. On a real meeting of 39
    minutes (28 December 2026, English and Malayalam, 22 hint words) that
    cost more than half of the text: 1,774 words with them against 5,372
    without, and 42 lines that held nothing but the end of the name list.
    So Whisper never sees them. Give it no hotwords and no prompt again
    without a measurement on a real meeting.

    Only a word Whisper itself wrote as a name is touched: it starts with a
    capital letter and does not start a sentence. Times are not changed."""
    names = {}
    for word in hints.split():
        if len(word) >= 4 and word.isascii() and word.isalpha():
            names.setdefault(word.lower(), word if word != word.lower() else word.capitalize())
    changed: dict[str, str] = {}
    if not names:
        return changed

    def fix(match: re.Match, text: str) -> str:
        word = match.group()
        before = text[: match.start()].rstrip()
        if not word[0].isupper() or not before or before[-1] in SENTENCE_END:
            return word
        better = spelling_for(word, names)
        if better is None:
            return word
        changed[word] = better
        return better

    for segment in segments:
        text = segment.get("text") or ""
        new = WORD.sub(lambda m, text=text: fix(m, text), text)
        if new == text:
            continue
        segment["text"] = new
        pieces = new.split()
        words = segment.get("words") or []
        if len(pieces) == len(words):
            for entry, piece in zip(words, pieces, strict=True):
                old = entry["word"]
                entry["word"] = old[: len(old) - len(old.lstrip())] + piece
        else:
            for entry in words:
                entry["word"] = WORD.sub(lambda m: changed.get(m.group(), m.group()), entry["word"])
    return changed


def speech_regions(
    audio: np.ndarray,
    rate: int = TARGET_RATE,
    threshold_db: float = -42.0,
    min_gap_s: float = 0.6,
    min_len_s: float = 0.4,
) -> list[tuple[float, float]]:
    """Stretches louder than the threshold, by energy. Used by the stand-ins
    for tests."""
    window = rate // 50
    usable = (len(audio) // window) * window
    if usable == 0:
        return []
    rms = np.sqrt(np.mean(np.square(audio[:usable].reshape(-1, window), dtype=np.float64), axis=1))
    loud = rms > 10 ** (threshold_db / 20)
    regions = []
    start = None
    quiet = 0
    for i, flag in enumerate(loud):
        if flag:
            if start is None:
                start = i
            quiet = 0
        elif start is not None:
            quiet += 1
            if quiet * 0.02 >= min_gap_s:
                end = i - quiet + 1
                if (end - start) * 0.02 >= min_len_s:
                    regions.append((start * 0.02, end * 0.02))
                start, quiet = None, 0
    if start is not None:
        end = len(loud) - quiet
        if (end - start) * 0.02 >= min_len_s:
            regions.append((start * 0.02, end * 0.02))
    return regions


def _stub_transcribe(audio: np.ndarray, task: str) -> list[dict]:
    """Deterministic stand-in: one line per stretch of sound."""
    out = []
    for index, (start, end) in enumerate(speech_regions(audio)):
        label = "english" if task == "translate" else "spoken"
        text = f"{label} line {index + 1}"
        span = (end - start) / 3
        words = [
            {"start": round(start + i * span, 2), "end": round(start + (i + 1) * span, 2), "word": f" {w}"}
            for i, w in enumerate(text.split())
        ]
        out.append({"start": round(start, 2), "end": round(end, 2), "text": text, "words": words})
    return out
