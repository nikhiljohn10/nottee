"""Speaker splitting and voice embeddings on the CPU (sherpa-onnx, no PyTorch)."""

from __future__ import annotations

import os

import numpy as np

from .common import TARGET_RATE, embedding_model, segmentation_model, stub_mode
from .transcriber import speech_regions

MAX_SAMPLES_PER_CLUSTER = 8      # voice samples kept per speaker of one meeting
SAMPLE_MIN_S = 1.5
SAMPLE_MAX_S = 12.0


def _threads() -> int:
    return max(1, min(4, os.cpu_count() or 1))


class Speakers:
    def __init__(self):
        self.extractor = None
        self.diarizer = None

    def _load_extractor(self):
        if self.extractor is None:
            import sherpa_onnx
            config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
                model=str(embedding_model()), num_threads=_threads(), debug=False, provider="cpu")
            if not config.validate():
                raise RuntimeError(f"The voice embedding model is missing: {embedding_model()}. Run engine\\setup.cmd.")
            self.extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config)
        return self.extractor

    def _load_diarizer(self):
        if self.diarizer is None:
            import sherpa_onnx
            config = sherpa_onnx.OfflineSpeakerDiarizationConfig(
                segmentation=sherpa_onnx.OfflineSpeakerSegmentationModelConfig(
                    pyannote=sherpa_onnx.OfflineSpeakerSegmentationPyannoteModelConfig(model=str(segmentation_model())),
                    num_threads=_threads(), debug=False, provider="cpu"),
                embedding=sherpa_onnx.SpeakerEmbeddingExtractorConfig(
                    model=str(embedding_model()), num_threads=_threads(), debug=False, provider="cpu"),
                clustering=sherpa_onnx.FastClusteringConfig(num_clusters=-1, threshold=0.5),
                min_duration_on=0.3,
                min_duration_off=0.5,
            )
            if not config.validate():
                raise RuntimeError("The speaker models are missing in data\\models\\speaker. Run engine\\setup.cmd.")
            self.diarizer = sherpa_onnx.OfflineSpeakerDiarization(config)
        return self.diarizer

    def embed(self, audio: np.ndarray) -> np.ndarray | None:
        """A unit-length voice embedding, or None when the audio is too short."""
        if stub_mode():
            return _stub_embed(audio)
        extractor = self._load_extractor()
        stream = extractor.create_stream()
        stream.accept_waveform(sample_rate=TARGET_RATE, waveform=audio)
        stream.input_finished()
        if not extractor.is_ready(stream):
            return None
        vector = np.array(extractor.compute(stream), dtype=np.float32)
        norm = float(np.linalg.norm(vector))
        return vector / norm if norm > 0 else None

    def diarize(self, audio: np.ndarray, progress=None) -> list[dict]:
        """Who spoke when: [{start, end, speaker}] in time order."""
        if stub_mode():
            return _stub_diarize(audio)
        diarizer = self._load_diarizer()

        def callback(done: int, total: int) -> int:
            if progress and total:
                progress(done / total)
            return 0

        result = diarizer.process(audio, callback=callback).sort_by_start_time()
        return [{"start": float(s.start), "end": float(s.end), "speaker": int(s.speaker)} for s in result]

    def cluster_samples(self, audio: np.ndarray, turns: list[dict]) -> dict[int, list[dict]]:
        """A few voice samples per speaker: the longest turns, each with its
        embedding and its place in the recording (so the GUI can play it)."""
        by_speaker: dict[int, list[dict]] = {}
        for turn in turns:
            by_speaker.setdefault(turn["speaker"], []).append(turn)
        out: dict[int, list[dict]] = {}
        for speaker, items in by_speaker.items():
            items = sorted(items, key=lambda t: t["end"] - t["start"], reverse=True)
            samples = []
            for turn in items:
                length = turn["end"] - turn["start"]
                if length < SAMPLE_MIN_S and samples:
                    break
                start = turn["start"]
                end = min(turn["end"], start + SAMPLE_MAX_S)
                piece = audio[int(start * TARGET_RATE): int(end * TARGET_RATE)]
                vector = self.embed(piece) if len(piece) >= TARGET_RATE // 2 else None
                if vector is None:
                    continue
                samples.append({"start": round(start, 2), "end": round(end, 2), "embedding": vector})
                if len(samples) >= MAX_SAMPLES_PER_CLUSTER:
                    break
            if samples:
                out[speaker] = samples
        return out


# --- stand-ins for tests ----------------------------------------------------

def _stub_embed(audio: np.ndarray) -> np.ndarray | None:
    """A crude but real voice fingerprint from the average spectrum in 64 bands.
    Different voices give different vectors, the same voice a similar one."""
    if len(audio) < TARGET_RATE // 2:
        return None
    frame = 512
    usable = (len(audio) // frame) * frame
    spec = np.abs(np.fft.rfft(audio[:usable].reshape(-1, frame) * np.hanning(frame), axis=1))
    energy = spec.sum(axis=1)
    loud = spec[energy > energy.max() * 0.1] if energy.max() > 0 else spec
    if len(loud) == 0:
        return None
    bands = np.log1p(loud[:, 1:257].reshape(len(loud), 64, 4).mean(axis=2)).mean(axis=0)
    # Take out the broad shape all speech shares; what is left differs
    # between voices (about 0.9 for the same voice, 0.5 for another one).
    x = np.linspace(-1.0, 1.0, 64)
    bands = bands - np.polyval(np.polyfit(x, bands, 8), x)
    norm = float(np.linalg.norm(bands))
    return (bands / norm).astype(np.float32) if norm > 0 else None


def _stub_diarize(audio: np.ndarray) -> list[dict]:
    """Splits by sound regions and groups them by the crude fingerprint."""
    turns = []
    centres: list[np.ndarray] = []
    for start, end in speech_regions(audio):
        vector = _stub_embed(audio[int(start * TARGET_RATE): int(end * TARGET_RATE)])
        speaker = 0
        if vector is not None:
            scores = [float(np.dot(vector, c)) for c in centres]
            if scores and max(scores) > 0.7:
                speaker = int(np.argmax(scores))
            else:
                centres.append(vector)
                speaker = len(centres) - 1
        turns.append({"start": start, "end": end, "speaker": speaker})
    return turns
