"""Turns a recorded meeting into a transcript with speakers.

Runs as its own process (python -m nottee_engine.pipeline job.json), started
by the engine API. That keeps the GPU memory free between meetings, and a
crash inside a native library cannot take the recorder down with it.
Progress is printed to stdout as one JSON object per line; the result is
written to <audio folder>/result.json.

Steps:
  1. read both tracks
  2. remove the loudspeaker echo from the microphone track
  3. Whisper on the system track and on the cleaned microphone track
  4. drop microphone lines that were only echo
  5. split the system track into speakers and cut its lines at speaker changes
  6. voice samples per speaker, saved next to the audio
  7. compare every speaker with the voiceprint library
  8. note where two people talk at once on the system track
"""

from __future__ import annotations

import difflib
import json
import os
import sys
import threading
import time
import traceback
from pathlib import Path

import numpy as np

from . import echo as echo_mod
from . import overlap as overlap_mod
from . import second as second_mod
from .audio_io import read_mono16k, track_path
from .common import TARGET_RATE, log, read_json, stub_mode, write_json_atomic
from .people import People
from .speakers import Speakers
from .transcriber import Transcriber

reached = [0.0]  # the last progress that was told


def emit(progress: float, step: str) -> None:
    reached[0] = float(progress)
    print(json.dumps({"progress": round(float(progress), 3), "step": step}), flush=True)


WORD_S = 0.03  # a word shorter than this has no real time
PIECE_S = 0.3  # a piece of a line shorter than this is not cut off


def split_by_speaker(segment: dict, turns: list[dict]) -> list[dict]:
    """Cut one Whisper line where the speaker changes, using word times."""

    def speaker_at(start: float, end: float):
        best, best_overlap = None, 0.0
        for turn in turns:
            overlap = min(end, turn["end"]) - max(start, turn["start"])
            if overlap > best_overlap:
                best, best_overlap = turn["speaker"], overlap
        if best is None:
            middle = (start + end) / 2
            near = min(turns, key=lambda t: min(abs(t["start"] - middle), abs(t["end"] - middle)), default=None)
            if near is not None and min(abs(near["start"] - middle), abs(near["end"] - middle)) < 1.0:
                best = near["speaker"]
        return best

    words = segment.get("words") or []
    if not turns:
        return [dict(segment, cluster=None)]
    if len(words) < 2:
        return [dict(segment, cluster=speaker_at(segment["start"], segment["end"]))]
    # When Whisper translates, it often gives a word no length: then its place
    # is not known, and it must not be a reason to cut the line.
    labels = [speaker_at(w["start"], w["end"]) if w["end"] - w["start"] >= WORD_S else None for w in words]
    if all(label is None for label in labels):
        return [dict(segment, cluster=speaker_at(segment["start"], segment["end"]))]
    # A word without a speaker belongs to its neighbour.
    for i, label in enumerate(labels):
        if label is None:
            labels[i] = (
                labels[i - 1]
                if i > 0 and labels[i - 1] is not None
                else next((x for x in labels[i + 1 :] if x is not None), None)
            )
    groups: list[list[int]] = []
    for i, label in enumerate(labels):
        if groups and labels[groups[-1][-1]] == label:
            groups[-1].append(i)
        else:
            groups.append([i])

    # One stray word is not a speaker change, nor is a moment.
    def stray(group: list[int]) -> bool:
        return len(group) < 2 or words[group[-1]]["end"] - words[group[0]]["start"] < PIECE_S

    merged: list[list[int]] = []
    for group in groups:
        if merged and stray(group):
            merged[-1].extend(group)
        elif merged and stray(merged[-1]):
            merged[-1].extend(group)
            for i in merged[-1]:
                labels[i] = labels[group[0]]
        else:
            merged.append(list(group))
    again: list[list[int]] = []
    for group in merged:
        if again and labels[again[-1][0]] == labels[group[0]]:
            again[-1].extend(group)
        else:
            again.append(group)
    if len(again) == 1:
        return [dict(segment, cluster=labels[again[0][0]])]
    out = []
    for group in again:
        part = [words[i] for i in group]
        out.append(
            {
                "start": part[0]["start"],
                "end": part[-1]["end"],
                "text": "".join(w["word"] for w in part).strip(),
                "words": part,
                "cluster": labels[group[0]],
            }
        )
    return out


def same_words(a: str, b: str) -> float:
    return difflib.SequenceMatcher(None, a.lower().split(), b.lower().split()).ratio()


OWN_SHARE = 0.3
OWN_WORDS = 3


WORD_ECHO = 0.8  # a word with more echo than this was said by the others
WORD_OWN = 0.3  # a word with less echo than this was said by the owner
LINE_ECHO = 0.9  # a line with more echo than this holds nothing of the owner


def _plain(word: str) -> str:
    return "".join(c for c in word.lower() if c.isalnum())


def _span(words: list[dict], run: list[int]) -> tuple[float, float]:
    return words[run[0]]["start"], words[run[-1]]["end"]


def cut_mixed_lines(mic_segments: list[dict], system_segments: list[dict], echo_info: dict) -> tuple[list[dict], int]:
    """Whisper sometimes writes the end of somebody else's sentence, faint as
    it is after the echo removal, and the owner's answer as one line. As a
    whole such a line is either kept, with words the owner never said, or
    dropped, with words the owner did say. So it is cut where the echo ends or
    begins, and only the owner's pieces are kept. Returns the lines and how
    many were cut. A line that is not mixed is returned as it is."""
    if not echo_info.get("echo") or "fine" not in echo_info:
        return mic_segments, 0
    others = [w for s in system_segments for w in s.get("words") or []]
    out, cut = [], 0
    for seg in mic_segments:
        words = seg.get("words") or []
        said = {_plain(w["word"]) for w in others if w["start"] < seg["end"] + 2.0 and w["end"] > seg["start"] - 2.0}
        echoed = []
        for word in words:
            share = echo_mod.word_share(echo_info, word["start"], word["end"])
            share = 0.0 if share is None else share
            # In between, both may have talked: then the others' text decides.
            echoed.append(share > WORD_ECHO or (share >= WORD_OWN and _plain(word["word"]) in said))
        # One word alone is no change of speaker, unless it stands at the edge
        # of the owner's words and the others said it.
        for i in range(1, len(words) - 1):
            if echoed[i - 1] == echoed[i + 1] != echoed[i]:
                echoed[i] = echoed[i - 1]
        runs: list[list[int]] = []
        for i in range(len(words)):
            if runs and echoed[runs[-1][-1]] == echoed[i]:
                runs[-1].append(i)
            else:
                runs.append([i])
        own = [r for r in runs if not echoed[r[0]] and len(r) >= 2]
        if own and is_echo_line(seg, system_segments, echo_info):
            # This line would be dropped. Words come back out of it only when
            # hardly any echo was found in them.
            own = [r for r in own if (echo_mod.word_share(echo_info, *_span(words, r)) or 0.0) < WORD_OWN]
        theirs = [r for r in runs if echoed[r[0]] and (len(r) >= 2 or _plain(words[r[0]]["word"]) in said)]
        if not own or not theirs:
            out.append(seg)
            continue
        cut += 1
        for run in own:
            part = [words[i] for i in run]
            text = "".join(w["word"] for w in part).strip()
            out.append({**seg, "start": part[0]["start"], "end": part[-1]["end"], "text": text, "words": part})
    return out, cut


def is_echo_line(seg: dict, system_segments: list[dict], echo_info: dict) -> bool:
    """A microphone line is echo when the echo remover took most of its
    energy, or when it says what a system line says at the same time.

    The first is looked at twice: as an average over the seconds, and by
    energy (LINE_ECHO), where the pauses between the words do not count. In
    that same recording 16 lines that were nothing but echo passed the
    average (measured on 28 December 2026).

    A short line (OWN_WORDS words or fewer) is kept when the echo remover
    found hardly any echo in it: that is the owner giving the same short
    answer as someone else ("Yes."). On a real recording of 88 minutes
    (measured on 24 December 2026) no line dropped for its words had less
    than 0.43 of its energy removed, so this limit changed nothing there."""
    share = echo_mod.echo_share(echo_info, seg["start"], seg["end"])
    loud = echo_mod.word_share(echo_info, seg["start"], seg["end"]) or 0.0
    if share > 0.8 or loud > LINE_ECHO:
        return True
    near = [s for s in system_segments if s["start"] < seg["end"] + 2.0 and s["end"] > seg["start"] - 2.0]
    repeated = max((same_words(seg["text"], s["text"]) for s in near), default=0.0)
    if near:
        repeated = max(repeated, same_words(seg["text"], " ".join(s["text"] for s in near)))
    own = share < OWN_SHARE and len(seg["text"].split()) <= OWN_WORDS
    return (repeated > 0.6 and not own) or (share > 0.5 and repeated > 0.35)


def drop_echo_lines(mic_segments: list[dict], system_segments: list[dict], echo_info: dict) -> tuple[list[dict], int]:
    """The microphone lines without those that are echo, and how many were."""
    if not echo_info.get("echo"):
        return mic_segments, 0
    kept = [seg for seg in mic_segments if not is_echo_line(seg, system_segments, echo_info)]
    return kept, len(mic_segments) - len(kept)


def save_clusters(folder: Path, samples: dict[int, list[dict]]) -> None:
    arrays = {f"c{cluster}": np.stack([s["embedding"] for s in items]) for cluster, items in samples.items()}
    refs = {str(cluster): [{"start": s["start"], "end": s["end"]} for s in items] for cluster, items in samples.items()}
    if arrays:
        np.savez(folder / "clusters.npz", **arrays)
    else:
        (folder / "clusters.npz").unlink(missing_ok=True)
    write_json_atomic(folder / "clusters.json", refs)


def load_cluster(folder: Path, cluster: int, version: str = "") -> tuple[np.ndarray | None, list[dict]]:
    """The voice samples of one speaker. `version` names a text that is not shown."""
    name = f"clusters.{version}" if version else "clusters"
    path = folder / f"{name}.npz"
    refs = (read_json(folder / f"{name}.json", {}) or {}).get(str(cluster), [])
    if not path.is_file():
        return None, refs
    with np.load(path, allow_pickle=False) as data:
        key = f"c{cluster}"
        return (data[key].astype(np.float32) if key in data.files else None), refs


def merge_clusters(folder: Path, source: int, target: int) -> None:
    """Two speakers of one meeting were the same person: join their samples."""
    path = folder / "clusters.npz"
    refs = read_json(folder / "clusters.json", {}) or {}
    arrays = {}
    if path.is_file():
        with np.load(path, allow_pickle=False) as data:
            arrays = {k: data[k] for k in data.files}
    a, b = arrays.pop(f"c{source}", None), arrays.get(f"c{target}")
    if a is not None:
        arrays[f"c{target}"] = a if b is None else np.vstack([b, a])
    refs[str(target)] = refs.get(str(target), []) + refs.pop(str(source), [])
    if arrays:
        np.savez(path, **arrays)
    write_json_atomic(folder / "clusters.json", refs)


def forget_clusters(folder: Path, clusters: list[int], version: str = "") -> None:
    """Somebody was deleted: the voice samples of the speakers that carried
    their name go too. `version` names a text of the meeting that is not shown
    (server/versions.js); its samples have a file of their own."""
    name = f"clusters.{version}" if version else "clusters"
    path = folder / f"{name}.npz"
    gone = {int(c) for c in clusters}
    if path.is_file():
        with np.load(path, allow_pickle=False) as data:
            arrays = {k: data[k] for k in data.files if k not in {f"c{c}" for c in gone}}
        if arrays:
            tmp = path.with_name(f"{name}.tmp.npz")
            np.savez(tmp, **arrays)
            os.replace(tmp, path)
        else:
            path.unlink()
    refs = read_json(folder / f"{name}.json", None)
    if refs is not None:
        write_json_atomic(folder / f"{name}.json", {k: v for k, v in refs.items() if int(k) not in gone})


def match_clusters(folder: Path, people: People, rejected: dict | None = None) -> dict:
    """Compare every speaker of a meeting with the library."""
    out = {}
    refs = read_json(folder / "clusters.json", {}) or {}
    for key in refs:
        embeddings, _ = load_cluster(folder, int(key))
        if embeddings is None:
            continue
        out[key] = people.match(embeddings, exclude=set((rejected or {}).get(key, [])))
    return out


def speaker_groups(folder: Path, segments: list[dict], turns: list[dict], samples: dict, people: People | None) -> dict:
    """Each speaker of a meeting: how long they spoke, and who they may be."""
    seconds: dict[int, float] = {}
    for turn in turns:
        seconds[turn["speaker"]] = seconds.get(turn["speaker"], 0.0) + turn["end"] - turn["start"]
    used = {seg["cluster"] for seg in segments if seg["cluster"] is not None} | set(samples)
    matches = match_clusters(folder, people) if people else {}
    return {
        str(cluster): {
            "seconds": round(seconds.get(cluster, 0.0), 1),
            "samples": len(samples.get(cluster, [])),
            "match": matches.get(str(cluster)),
        }
        for cluster in sorted(used)
    }


def stored_turns(turns: list[dict]) -> list[dict]:
    """The turns for the meeting's record; `cut` marks a piece that goes on
    from the one before it (see whole_turns() in regroup.py)."""
    return [
        {
            "start": round(t["start"], 2),
            "end": round(t["end"], 2),
            "cluster": t["speaker"],
            **({"cut": True} if t.get("cut") else {}),
        }
        for t in turns
    ]


def process(job: dict) -> dict:
    folder = Path(job["dir"])
    language = None if job.get("language") in (None, "", "auto") else job["language"]
    hints = " ".join(str(job.get("hints") or "").split())[:400]
    task = job.get("task") or "translate"
    emit(0.01, "Reading the recording")
    tracks = {}
    for name in ("system", "mic"):
        path = track_path(folder, name)
        if path is not None:
            tracks[name] = read_mono16k(path)
    if not tracks:
        raise RuntimeError("This meeting has no audio to transcribe.")
    duration = max(len(a) for a in tracks.values()) / TARGET_RATE

    echo_info = {"echo": False}
    mic_for_whisper = tracks.get("mic")
    if "mic" in tracks and "system" in tracks:
        emit(0.03, "Removing loudspeaker echo from the microphone track")
        mic_for_whisper, echo_info = echo_mod.remove_echo(tracks["mic"], tracks["system"])
        # Only the cleaned track is used from here on; do not keep the raw one
        # in memory next to it for the whole transcription.
        tracks["mic"] = mic_for_whisper

    transcriber = Transcriber(job.get("model") or "medium", job.get("computeType") or "int8")
    transcriber.tell = lambda text: emit(reached[0], text)
    emit(0.06, "Loading Whisper")
    transcriber.load()

    spans = {"system": (0.08, 0.50), "mic": (0.50, 0.74)} if "system" in tracks else {"mic": (0.08, 0.74)}
    raw: dict[str, list[dict]] = {}
    detected = {}
    respelled: dict[str, str] = {}
    for name in ("system", "mic"):
        if name not in tracks:
            continue
        low, high = spans[name]
        label = "the computer's sound" if name == "system" else "your microphone"
        emit(low, f"Transcribing {label}")
        audio = mic_for_whisper if name == "mic" else tracks[name]
        raw[name], info = transcriber.transcribe(
            audio,
            language,
            task,
            progress=lambda p, low=low, high=high, label=label: emit(low + (high - low) * p, f"Transcribing {label}"),
            hints=hints,
        )
        detected[name] = info
        respelled.update(info.get("respelled") or {})

    original = []
    if job.get("keepOriginal") and task == "translate":
        # This second pass takes as long as the first, so it reports how far
        # it is in the same way; without that the engine would take a long
        # meeting for stuck and end it.
        low, width = 0.74, 0.02 / len(raw)
        for name in raw:
            label = "the computer's sound" if name == "system" else "your microphone"
            step = f"Writing the text as spoken ({label})"
            emit(low, step)
            audio = mic_for_whisper if name == "mic" else tracks[name]
            lines, spoken = transcriber.transcribe(
                audio,
                language,
                "transcribe",
                progress=lambda p, low=low, step=step: emit(low + width * p, step),
                hints=hints,
            )
            low += width
            respelled.update(spoken.get("respelled") or {})
            original += [{"track": name, "start": s["start"], "end": s["end"], "text": s["text"]} for s in lines]
        original.sort(key=lambda s: s["start"])

    dropped = 0
    if "mic" in raw and "system" in raw:
        raw["mic"], mixed = cut_mixed_lines(raw["mic"], raw["system"], echo_info)
        if mixed:
            log(f"echo: {mixed} lines held words of the others and of the owner; only the owner's were kept")
        raw["mic"], dropped = drop_echo_lines(raw["mic"], raw["system"], echo_info)
    # The microphone's audio is not needed for the speakers: let it go before
    # the speaker models take their memory.
    audio = mic_for_whisper = None
    tracks.pop("mic", None)

    speakers = Speakers()
    overlaps: list[dict] | None = [] if "system" not in tracks else None
    turns: list[dict] = []
    samples: dict[int, list[dict]] = {}
    if "system" in tracks:
        emit(0.76, "Finding out who spoke when")
        turns = speakers.diarize(
            tracks["system"], progress=lambda p: emit(0.76 + 0.14 * p, "Finding out who spoke when")
        )
        emit(0.90, "Grouping the voices")
        found = len({t["speaker"] for t in turns})
        turns = speakers.group(
            tracks["system"],
            turns,
            job.get("speakers"),
            progress=lambda p: emit(0.90 + 0.02 * p, "Grouping the voices"),
        )
        log(f"speakers: {found} groups from the splitter, {len({t['speaker'] for t in turns})} after grouping by voice")
        emit(0.92, "Taking voice samples")
        samples = speakers.cluster_samples(tracks["system"], turns)
        # Where two of the others talk at once. This only marks lines in the
        # reader, so a failure here must not cost the transcript: the result
        # then says "not known" (None), which is not "none" ([]).
        emit(0.95, "Looking for two voices at once")
        try:
            overlaps = overlap_mod.two_voices(tracks["system"])
        except Exception as error:
            log(f"two voices: not found out ({type(error).__name__}: {error})")
            overlaps = None
    save_clusters(folder, samples)

    # The parts where somebody speaks and no word was written are heard again
    # (second.py). It only adds to the transcript, so a failure costs nothing.
    missed: list[dict] = []
    if "system" in tracks:
        _test_skip(folder, raw["system"])
        if job.get("secondPass"):
            try:
                found, missed = second_mod.run(
                    tracks["system"],
                    turns,
                    raw["system"],
                    lambda piece: transcriber.hear(piece, language, task),
                    hints,
                    lambda n, of: emit(0.955, f"Listening again to parts without words ({n + 1} of {of})"),
                )
                raw["system"] += found
                log(f"second pass: {len(found)} parts added, {len(missed)} left as suggestions")
            except Exception as error:
                log(f"second pass: {type(error).__name__}: {error}")

    segments = []
    system: list[dict] = []
    # `whole` says which pieces were one line of Whisper's, so that sorting the
    # voices anew (regroup.py) can put them together again.
    for whole, seg in enumerate(raw.get("system", [])):
        for part in split_by_speaker(seg, turns):
            system.append(
                {"track": "system", **part, "whole": whole, **({"second": True} if seg.get("second") else {})}
            )
    if system and "system" in tracks:
        emit(0.96, "Listening to the short lines")
        system = speakers.place(tracks["system"], turns, system)
    segments += system
    for seg in raw.get("mic", []):
        segments.append({"track": "mic", **seg, "cluster": None})
    segments.sort(key=lambda s: (s["start"], s["track"]))
    for index, seg in enumerate(segments):
        seg["id"] = index
        seg["start"], seg["end"] = round(seg["start"], 2), round(seg["end"], 2)

    emit(0.97, "Comparing voices with the people you named")
    people = People(Path(job["peopleDir"])) if job.get("peopleDir") else None
    clusters = speaker_groups(folder, segments, turns, samples, people)

    main = detected.get("system") or detected.get("mic") or {}
    result = {
        "ok": True,
        "durationMs": int(duration * 1000),
        "whisper": {
            "model": transcriber.model_name,
            "language": job.get("language") or "auto",
            "detected": main.get("language"),
            "task": task,
            "device": transcriber.device,
            "computeType": transcriber.compute_type,
            "notes": transcriber.notes,
            "hints": hints,
            "respelled": respelled,
            "finishedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        },
        "echo": {
            k: echo_info.get(k)
            for k in (
                "echo",
                "delayMs",
                "correlation",
                "meanEchoShare",
                "clearShare",
                "delayMinMs",
                "delayMaxMs",
                "delayChanges",
            )
        },
        "droppedEchoLines": dropped,
        "segments": segments,
        "original": original,
        "clusters": clusters,
        "turns": stored_turns(turns),
        "overlaps": overlaps,
        "missed": missed,
    }
    write_json_atomic(folder / "result.json", result)
    return result


def _signs_of_life() -> None:
    """Tell the engine every 10 seconds that this process is still running.
    (Whether the work is getting anywhere is judged from the progress.)"""

    def beat() -> None:
        while True:
            time.sleep(10)
            try:
                print(json.dumps({"alive": True}), flush=True)
            except (OSError, ValueError):
                return

    threading.Thread(target=beat, daemon=True).start()


def _test_skip(folder: Path, lines: list[dict]) -> None:
    """Stand-in mode only: a file `skip.test` holding a number makes Whisper
    miss that line, to test the second pass."""
    marker = folder / "skip.test"
    if stub_mode() and marker.is_file():
        lines[:] = [line for i, line in enumerate(lines) if i != int(marker.read_text(encoding="utf-8"))]


def _test_hang(folder: Path) -> None:
    """Stand-in mode only: a file `hang.test` holding a number makes that many
    runs for this meeting stop getting anywhere, to test the watchdog."""
    marker = folder / "hang.test"
    if not stub_mode() or not marker.is_file():
        return
    left = int(marker.read_text(encoding="utf-8").strip() or 0)
    if left <= 0:
        return
    marker.write_text(str(left - 1), encoding="utf-8")
    emit(0.27, "Transcribing the computer's sound")
    while True:
        time.sleep(3600)


def _test_crash(folder: Path) -> None:
    """Stand-in mode only: a file `crash.test` holding a number makes that
    many runs for this meeting die the way a crash in a native library does:
    at once, with an exit code and no error message."""
    marker = folder / "crash.test"
    if not stub_mode() or not marker.is_file():
        return
    left = int(marker.read_text(encoding="utf-8").strip() or 0)
    if left <= 0:
        return
    marker.write_text(str(left - 1), encoding="utf-8")
    emit(0.41, "Transcribing your microphone")
    log("stand-in crash")
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(0xC0000409 & 0x7FFFFFFF)


def main() -> int:
    job = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    _signs_of_life()
    try:
        _test_hang(Path(job["dir"]))
        _test_crash(Path(job["dir"]))
        process(job)
    except Exception as error:
        log(traceback.format_exc())
        write_json_atomic(Path(job["dir"]) / "result.json", {"ok": False, "error": f"{type(error).__name__}: {error}"})
        print(json.dumps({"error": f"{type(error).__name__}: {error}"}), flush=True)
        return 1
    # The result is on disk. Nothing after this point may turn it into a
    # failure: if the engine no longer listens, the last message is dropped.
    try:
        emit(1.0, "Done")
    except (OSError, ValueError):
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
