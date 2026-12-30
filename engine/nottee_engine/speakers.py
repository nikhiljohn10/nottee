"""Speaker splitting and voice embeddings on the CPU (sherpa-onnx, no PyTorch)."""

from __future__ import annotations

import os

import numpy as np

from . import placing, voices
from .common import TARGET_RATE, embedding_model, segmentation_model, stub_mode
from .transcriber import speech_regions

MAX_SAMPLES_PER_CLUSTER = 8  # voice samples kept per speaker of one meeting
SAMPLE_MIN_S = 1.5
SAMPLE_MAX_S = 12.0

# Regrouping after the speaker splitting (see regroup). Measured on the first
# real meeting (66 minutes, 9 people named by Meet's captions): the splitter
# alone made 191 groups; with these values 8 groups hold nearly all speech and
# their sizes match the people. At 0.45 the two main speakers ran together,
# so 0.6 leaves a margin on the side of too many groups, which the owner can
# merge by hand, rather than too few, which cannot be split again.
REGROUP_MERGE = 0.6  # groups whose voices are at least this similar are one person
REGROUP_SMALL_S = 20.0  # a group with less speech than this is a leftover ...
REGROUP_ATTACH = 0.35  # ... and joins the nearest large group when at least this similar
REGROUP_GAP_S = 2.0  # a turn too short for a voice sample goes with its neighbour in time
EMBED_MIN_S = 1.0
# The most audio of one turn that is turned into one voice embedding. The
# model's memory grows with the length, and a turn of many minutes (one person
# presenting) would need gigabytes. A minute of speech describes a voice as
# well as ten do; turns up to this length are used whole, as before.
EMBED_MAX_S = 60.0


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
                model=str(embedding_model()), num_threads=_threads(), debug=False, provider="cpu"
            )
            if not config.validate():
                raise RuntimeError(
                    f"The voice embedding model is missing: {embedding_model()}. In Settings, under Engine and updates, press Download models."
                )
            self.extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config)
        return self.extractor

    def _load_diarizer(self):
        if self.diarizer is None:
            import sherpa_onnx

            config = sherpa_onnx.OfflineSpeakerDiarizationConfig(
                segmentation=sherpa_onnx.OfflineSpeakerSegmentationModelConfig(
                    pyannote=sherpa_onnx.OfflineSpeakerSegmentationPyannoteModelConfig(model=str(segmentation_model())),
                    num_threads=_threads(),
                    debug=False,
                    provider="cpu",
                ),
                embedding=sherpa_onnx.SpeakerEmbeddingExtractorConfig(
                    model=str(embedding_model()), num_threads=_threads(), debug=False, provider="cpu"
                ),
                clustering=sherpa_onnx.FastClusteringConfig(num_clusters=-1, threshold=0.5),
                min_duration_on=0.3,
                min_duration_off=0.5,
            )
            if not config.validate():
                raise RuntimeError(
                    "The speaker models are missing in data\\models\\speaker. In Settings, under Engine and updates, press Download models."
                )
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

    def regroup(self, audio: np.ndarray, turns: list[dict], progress=None) -> list[dict]:
        """Put the splitter's groups back together by voice. On real meetings
        the splitter gives one person many groups; a voice embedding per turn
        shows which of them are the same voice."""
        if stub_mode() or len(turns) < 2:
            return turns
        vectors = []
        for index, turn in enumerate(turns):
            piece = turn_audio(audio, turn["start"], turn["end"])
            vectors.append(self.embed(piece) if len(piece) >= int(EMBED_MIN_S * TARGET_RATE) else None)
            if progress and index % 20 == 0:
                progress(index / len(turns))
        labels = regroup_labels(turns, vectors)
        return [{**turn, "speaker": label} for turn, label in zip(turns, labels, strict=True)]

    def group(self, audio: np.ndarray, turns: list[dict], count: int | None = None, progress=None) -> list[dict]:
        """Who is who. `count` is the number of people when the owner said it.
        Without it the grouping by turns (regroup) stays, unless listening to
        every second of the speech finds more people than that one did."""
        if not turns or (stub_mode() and not count):
            return turns
        if count == 1:
            return [{**turn, "speaker": 0} for turn in turns]
        tell = progress or (lambda p: None)
        by_turns = None
        if not count:
            by_turns = self.regroup(audio, turns, lambda p: tell(0.4 * p))
        places, vectors = [], []
        asked = voices.windows(turns)
        for i, place in enumerate(asked):
            vector = self.embed(audio[int(place[0] * TARGET_RATE) : int(place[1] * TARGET_RATE)])
            if vector is not None:
                places.append(place)
                vectors.append(vector)
            if i % 20 == 0:
                tell((0.0 if count else 0.4) + (1.0 if count else 0.6) * i / len(asked))
        if count:
            if not vectors:
                return [{**turn, "speaker": 0} for turn in turns]
            return voices.cut_turns(turns, places, voices.cluster(np.stack(vectors), count))
        talked: dict[int, float] = {}
        for turn in by_turns:
            talked[turn["speaker"]] = talked.get(turn["speaker"], 0.0) + turn["end"] - turn["start"]
        least = max(1, sum(1 for s in talked.values() if s >= REGROUP_SMALL_S))
        labels = voices.find_groups(np.stack(vectors), least) if vectors else None
        return by_turns if labels is None else voices.cut_turns(turns, places, labels)

    def place(self, audio: np.ndarray, turns: list[dict], lines: list[dict], progress=None) -> list[dict]:
        """Short lines go to the voice they sound like (placing.py)."""
        return placing.place(audio, turns, lines, self.embed, progress)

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
                piece = audio[int(start * TARGET_RATE) : int(end * TARGET_RATE)]
                vector = self.embed(piece) if len(piece) >= TARGET_RATE // 2 else None
                if vector is None:
                    continue
                samples.append({"start": round(start, 2), "end": round(end, 2), "embedding": vector})
                if len(samples) >= MAX_SAMPLES_PER_CLUSTER:
                    break
            if samples:
                out[speaker] = samples
        return out


def turn_audio(audio: np.ndarray, start: float, end: float, max_s: float = EMBED_MAX_S) -> np.ndarray:
    """The audio of one turn for its voice embedding: the whole turn, or the
    middle `max_s` seconds of a turn that is longer."""
    first, last = int(start * TARGET_RATE), int(end * TARGET_RATE)
    most = int(max_s * TARGET_RATE)
    if last - first > most:
        first += (last - first - most) // 2
        last = first + most
    return audio[first:last]


def regroup_labels(
    turns: list[dict],
    vectors: list,
    merge: float = REGROUP_MERGE,
    small_s: float = REGROUP_SMALL_S,
    attach: float = REGROUP_ATTACH,
    gap_s: float = REGROUP_GAP_S,
) -> list[int]:
    """New group numbers for the turns, numbered in the order the groups first
    speak. vectors[i] is the unit voice embedding of turns[i], or None when
    the turn was too short for one."""
    count = len(turns)
    labels = [int(t["speaker"]) for t in turns]
    length = [max(0.0, float(t["end"]) - float(t["start"])) for t in turns]

    def centres() -> dict[int, np.ndarray]:
        sums: dict[int, np.ndarray] = {}
        for i in range(count):
            if vectors[i] is not None:
                sums[labels[i]] = sums.get(labels[i], 0) + np.asarray(vectors[i], dtype=np.float64) * max(
                    length[i], 1e-3
                )
        return sums

    def unit(rows: list[np.ndarray]) -> np.ndarray:
        m = np.stack(rows)
        return m / np.maximum(np.linalg.norm(m, axis=1, keepdims=True), 1e-9)

    # 1. Join the two most similar groups until no two are similar enough.
    sums = centres()
    while len(sums) > 1:
        keys = list(sums)
        m = unit([sums[k] for k in keys])
        sim = m @ m.T
        np.fill_diagonal(sim, -1.0)
        i, j = np.unravel_index(int(np.argmax(sim)), sim.shape)
        if sim[i, j] < merge:
            break
        keep, gone = keys[i], keys[j]
        sums[keep] = sums[keep] + sums.pop(gone)
        labels = [keep if x == gone else x for x in labels]

    # 2. Leftovers with little speech join the nearest large group, if close.
    total: dict[int, float] = {}
    for i in range(count):
        total[labels[i]] = total.get(labels[i], 0.0) + length[i]
    large = [k for k in sums if total[k] >= small_s]
    if large:
        big = unit([sums[k] for k in large])
        for key in [k for k in sums if total[k] < small_s]:
            scores = big @ (sums[key] / max(float(np.linalg.norm(sums[key])), 1e-9))
            if float(scores.max()) >= attach:
                target = large[int(np.argmax(scores))]
                labels = [target if x == key else x for x in labels]

    # 3. Groups without any voice sample go with the nearest turn in time.
    known = set(centres())
    order = sorted(range(count), key=lambda i: turns[i]["start"])
    settled = list(labels)
    for pos, i in enumerate(order):
        if labels[i] in known:
            continue
        best = None
        for other in (pos - 1, pos + 1):
            if 0 <= other < count:
                j = order[other]
                gap = max(turns[i]["start"] - turns[j]["end"], turns[j]["start"] - turns[i]["end"], 0.0)
                if labels[j] in known and gap <= gap_s and (best is None or gap < best[0]):
                    best = (gap, labels[j])
        if best:
            settled[i] = best[1]

    numbers: dict[int, int] = {}
    for i in order:
        numbers.setdefault(settled[i], len(numbers))
    return [numbers[x] for x in settled]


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
        vector = _stub_embed(audio[int(start * TARGET_RATE) : int(end * TARGET_RATE)])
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
