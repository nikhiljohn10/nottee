"""Whisper through faster-whisper / CTranslate2.

Task "translate" writes everything in English whatever was spoken; that is
the transcript the owner wants for meetings that mix English and Malayalam.
Task "transcribe" writes each language as spoken.
"""

from __future__ import annotations

import time

import numpy as np

from .common import TARGET_RATE, add_nvidia_dll_dirs, log, stub_mode, whisper_dir


class Transcriber:
    def __init__(self, model: str = "medium", compute_type: str = "int8"):
        self.model_name = model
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
        raise RuntimeError(f"Whisper could not be loaded: {last}")

    def transcribe(
        self, audio: np.ndarray, language: str | None, task: str, progress=None, hints: str = ""
    ) -> tuple[list[dict], dict]:
        """audio: float32 mono at 16 kHz. Returns (segments, info). Each
        segment has start, end, text and words (with their own times).
        hints: names and words likely to be said, separated by spaces; Whisper
        then prefers those spellings when it hears them."""
        duration = len(audio) / TARGET_RATE
        if stub_mode():
            return _stub_transcribe(audio, task), {
                "language": language or "en",
                "languageProbability": 1.0,
                "duration": duration,
            }
        self.load()
        segments, info = self.model.transcribe(
            audio,
            task=task,
            language=language,
            multilingual=language is None,  # detect the language again for every segment
            beam_size=5,
            vad_filter=True,  # skip silence, where Whisper invents text
            condition_on_previous_text=False,  # no carry-over of earlier text
            word_timestamps=True,
            hotwords=hints or None,
        )
        out = []
        for segment in segments:
            text = segment.text.strip()
            if progress and duration > 0:
                progress(min(1.0, segment.end / duration))
            if not text:
                continue
            words = [
                {"start": round(float(w.start), 2), "end": round(float(w.end), 2), "word": w.word}
                for w in (segment.words or [])
            ]
            out.append(
                {
                    "start": round(float(segment.start), 2),
                    "end": round(float(segment.end), 2),
                    "text": text,
                    "words": words,
                }
            )
        return out, {
            "language": info.language,
            "languageProbability": round(float(info.language_probability), 2),
            "duration": duration,
        }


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
