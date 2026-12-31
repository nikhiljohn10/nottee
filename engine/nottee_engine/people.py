"""The voiceprint library: who nottee knows, and matching voices against it.

A voiceprint is biometric data. Everything here stays in <data>/people on
this computer, is never part of any upload, and a person can be deleted
completely.

  people.json        id, name, colour, sample count, thresholds, history
  <personId>.npz     that person's voice embeddings ("pos"), the embeddings
                     of voices that were wrongly taken for them ("neg"), and
                     where each sample came from ("refs")

Nothing is retrained. Recognition gets better because the library holds more,
and more varied, samples of each voice.
"""

from __future__ import annotations

import copy
import json
import os
import re
import secrets
import threading
import time
from pathlib import Path

import numpy as np

from .common import read_json, write_json_atomic

COLORS = [
    "#2b4cd9",
    "#c2357e",
    "#0e8f86",
    "#d9691e",
    "#7a4bd1",
    "#6e8b1c",
    "#d13b3b",
    "#3d7fb8",
    "#a05a2c",
    "#3f8f4f",
    "#b0448f",
    "#5566aa",
]
MAX_SAMPLES = 200

# Similarity is the cosine between unit embeddings: 1.0 is the same recording,
# the same person on another day is usually 0.5 to 0.8, strangers below 0.3.
AUTO_START = 0.62  # label automatically at or above this
AUTO_FLOOR = 0.48  # never relax below this
AUTO_CEILING = 0.80
SUGGEST = 0.40  # offer "probably ...?" at or above this
RELAX_AFTER = 8  # confirmations just below the threshold before it is lowered
RELAX_STEP = 0.03


class People:
    def __init__(self, folder: Path):
        self.folder = Path(folder)
        self.lock = threading.RLock()
        self.cache: dict[str, dict] = {}
        self.kept: dict[str, dict] = {}  # how things were, for undo; in memory only

    # --- storage ---

    def _index_path(self) -> Path:
        return self.folder / "people.json"

    def _load_index(self) -> dict:
        data = read_json(self._index_path(), None)
        if not isinstance(data, dict):
            data = {}
        data.setdefault("people", [])
        data.setdefault("autoThreshold", AUTO_START)
        data.setdefault("suggestThreshold", SUGGEST)
        data.setdefault("rev", 0)
        data.setdefault("history", [])
        return data

    def _save_index(self, data: dict) -> None:
        data["rev"] = int(data.get("rev", 0)) + 1
        data["history"] = data.get("history", [])[-400:]
        write_json_atomic(self._index_path(), data)

    def _voice_path(self, person_id: str) -> Path:
        # The id becomes a file name: only the form this class gives out.
        if not re.fullmatch(r"p_[0-9a-f]{8}", str(person_id)):
            raise KeyError("No such person")
        return self.folder / f"{person_id}.npz"

    def _load_voice(self, person_id: str) -> dict:
        if person_id in self.cache:
            return self.cache[person_id]
        voice = {"pos": np.zeros((0, 0), dtype=np.float32), "neg": np.zeros((0, 0), dtype=np.float32), "refs": []}
        path = self._voice_path(person_id)
        if path.is_file():
            with np.load(path, allow_pickle=False) as data:
                voice["pos"] = data["pos"].astype(np.float32)
                voice["neg"] = data["neg"].astype(np.float32)
                voice["refs"] = json.loads(str(data["refs"]))
        self.cache[person_id] = voice
        return voice

    def _save_voice(self, person_id: str, voice: dict) -> None:
        self.folder.mkdir(parents=True, exist_ok=True)
        tmp = self.folder / f"{person_id}.{os.getpid()}.tmp.npz"
        np.savez(tmp, pos=voice["pos"], neg=voice["neg"], refs=np.array(json.dumps(voice["refs"])))
        os.replace(tmp, self._voice_path(person_id))
        self.cache[person_id] = voice

    def _remove_voice(self, person_id: str) -> None:
        """The person's voice file, and any temporary copy of it that a save
        left behind when the engine was ended in the middle of it."""
        self._voice_path(person_id).unlink(missing_ok=True)
        if self.folder.is_dir():
            for path in self.folder.iterdir():
                if path.name.startswith(f"{person_id}.") and path.name.endswith(".tmp.npz"):
                    path.unlink(missing_ok=True)
        self.cache.pop(person_id, None)

    # --- a meeting that is split, or put back together ---

    def follow_split(self, meeting: str, parts: list[dict]) -> None:
        """Voice samples say which meeting they come from. After a split they
        belong to the part that holds them. One that lies in no part keeps the
        old meeting, which is in the trash then."""

        def move(ref: dict) -> dict:
            if ref.get("meeting") != meeting:
                return ref
            middle = (float(ref.get("start", 0)) + float(ref.get("end", 0))) / 2
            for part in parts:
                if part["start"] <= middle < part["end"]:
                    start = round(max(0.0, ref["start"] - part["start"]), 3)
                    end = round(min(ref["end"], part["end"]) - part["start"], 3)
                    return {**ref, "meeting": part["meeting"], "start": start, "end": end}
            return ref

        self._rewrite_refs(move)

    def follow_join(self, meeting: str, parts: list[dict], names: dict[str, str]) -> None:
        """The way back. `names` says who each speaker of the whole meeting is;
        a sample that a part gave to somebody else goes, as when a name is
        taken back."""
        starts = {part["meeting"]: float(part["start"]) for part in parts}

        def move(ref: dict, person_id: str) -> dict | None:
            if ref.get("meeting") not in starts:
                return ref
            if not _held(ref) and names.get(str(ref.get("cluster"))) != person_id:
                return None
            start = starts[ref["meeting"]]
            moved = {"start": round(ref["start"] + start, 3), "end": round(ref["end"] + start, 3)}
            return {**ref, "meeting": meeting, **moved}

        self._rewrite_refs(move, with_person=True)

    def _rewrite_refs(self, move, with_person: bool = False) -> None:
        with self.lock:
            data = self._load_index()
            changed = False
            for person in data["people"]:
                voice = self._load_voice(person["id"])
                refs = [move(ref, person["id"]) if with_person else move(ref) for ref in voice["refs"]]
                if refs == voice["refs"]:
                    continue
                keep = [i for i, ref in enumerate(refs) if ref is not None]
                pos = voice["pos"][keep] if len(refs) else voice["pos"]
                self._save_voice(person["id"], {**voice, "pos": pos, "refs": [refs[i] for i in keep]})
                person["sampleCount"] = len(keep)
                changed = True
            if changed:
                self.kept.clear()
                self._save_index(data)

    # --- undo ---

    KEPT_FILES = ("clusters.npz", "clusters.json")

    def keep(self, folder: Path) -> dict:
        """Remember the library and the voice samples of one meeting, so that
        what the owner does next can be taken back. Never written to disk."""
        with self.lock:
            data = self._load_index()
            token = secrets.token_hex(8)
            self.kept[token] = {
                "folder": str(folder),
                "data": copy.deepcopy(data),
                "voices": {
                    p["id"]: {**voice, "refs": list(voice["refs"])}
                    for p in data["people"]
                    for voice in [self._load_voice(p["id"])]
                },
                "files": {name: (folder / name).read_bytes() for name in self.KEPT_FILES if (folder / name).is_file()},
            }
            while len(self.kept) > 60:
                self.kept.pop(next(iter(self.kept)))
            return {"token": token, "rev": data["rev"]}

    def put_back(self, token: str, folder: Path, rev: int) -> dict:
        """The library as keep() saw it. Refused when it has changed since the
        step that is taken back (`rev`), because that change would be lost."""
        with self.lock:
            then = self.kept.get(token)
            now = self._load_index()
            if then is None or then["folder"] != str(folder) or now["rev"] != rev:
                raise ValueError("This can no longer be undone.")
            for person_id, voice in then["voices"].items():
                current = self._load_voice(person_id)
                same = current["refs"] == voice["refs"] and np.array_equal(current["neg"], voice["neg"])
                if not same or not np.array_equal(current["pos"], voice["pos"]):
                    self._save_voice(person_id, {**voice, "refs": list(voice["refs"])})
            for person in now["people"]:
                if person["id"] not in then["voices"]:
                    self._remove_voice(person["id"])
            for name, content in then["files"].items():
                tmp = folder / f"{name}.undo.tmp"
                tmp.write_bytes(content)
                os.replace(tmp, folder / name)
            data = copy.deepcopy(then["data"])
            data["rev"] = now["rev"]
            self._save_index(data)
            del self.kept[token]
            return {"rev": data["rev"]}

    # --- reading ---

    def summary(self) -> dict:
        with self.lock:
            data = self._load_index()
            return {
                "people": data["people"],
                "autoThreshold": data["autoThreshold"],
                "suggestThreshold": data["suggestThreshold"],
                "rev": data["rev"],
            }

    def samples(self, person_id: str) -> list[dict]:
        with self.lock:
            return list(self._load_voice(person_id)["refs"])

    # --- changes ---

    def create(self, name: str) -> dict:
        with self.lock:
            data = self._load_index()
            name = " ".join(str(name).split())[:120]
            if not name:
                raise ValueError("A person needs a name.")
            existing = next((p for p in data["people"] if p["name"].lower() == name.lower()), None)
            if existing:
                return existing
            person = {
                "id": "p_" + secrets.token_hex(4),
                "name": name,
                "color": COLORS[len(data["people"]) % len(COLORS)],
                "sampleCount": 0,
                "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "threshold": None,
                "confirmed": 0,
                "rejected": 0,
            }
            data["people"].append(person)
            self._save_index(data)
            return person

    def update(self, person_id: str, name: str | None = None, threshold=...) -> dict:
        with self.lock:
            data = self._load_index()
            person = self._find(data, person_id)
            if name is not None:
                name = " ".join(str(name).split())[:120]
                if not name:
                    raise ValueError("A person needs a name.")
                person["name"] = name
            if threshold is not ...:
                person["threshold"] = None if threshold is None else float(min(AUTO_CEILING, max(0.3, threshold)))
            self._save_index(data)
            return person

    def set_thresholds(self, auto: float | None = None, suggest: float | None = None) -> dict:
        with self.lock:
            data = self._load_index()
            if auto is not None:
                data["autoThreshold"] = float(min(AUTO_CEILING, max(0.3, auto)))
            if suggest is not None:
                data["suggestThreshold"] = float(min(data["autoThreshold"], max(0.2, suggest)))
            self._save_index(data)
            return self.summary()

    def delete(self, person_id: str) -> None:
        """Removes the person and every piece of their voice data."""
        with self.lock:
            data = self._load_index()
            self._find(data, person_id)
            self.kept.clear()  # nothing of this person's voice may stay, also not for an undo
            data["people"] = [p for p in data["people"] if p["id"] != person_id]
            data["history"] = [h for h in data["history"] if h.get("person") != person_id]
            self._remove_voice(person_id)
            self._save_index(data)

    def merge(self, source_id: str, target_id: str) -> dict:
        """Two entries turned out to be one person: move every sample."""
        with self.lock:
            if source_id == target_id:
                raise ValueError("Choose two different people.")
            self.kept.clear()
            data = self._load_index()
            self._find(data, source_id)
            target = self._find(data, target_id)
            a, b = self._load_voice(source_id), self._load_voice(target_id)
            b["pos"] = _stack(b["pos"], a["pos"])
            b["refs"] = b["refs"] + a["refs"]
            b["neg"] = _stack(b["neg"], a["neg"])
            self._trim(b)
            self._save_voice(target_id, b)
            target["sampleCount"] = len(b["refs"])
            data["people"] = [p for p in data["people"] if p["id"] != source_id]
            self._remove_voice(source_id)
            self._save_index(data)
            return target

    def add_samples(
        self, person_id: str, embeddings: np.ndarray, refs: list[dict], score: float | None = None, kind: str = "manual"
    ) -> dict:
        """Confirming or naming a speaker adds that speaker's voice samples to
        the person. `kind` is how the label came about (auto, suggestion,
        manual); with a score it also feeds the thresholds."""
        with self.lock:
            data = self._load_index()
            person = self._find(data, person_id)
            voice = self._load_voice(person_id)
            # Replace samples from the same speaker of the same meeting.
            keys = {(r.get("meeting"), r.get("cluster")) for r in refs}
            keep = [i for i, r in enumerate(voice["refs"]) if (r.get("meeting"), r.get("cluster")) not in keys]
            voice["pos"] = voice["pos"][keep] if len(voice["refs"]) else voice["pos"]
            voice["refs"] = [voice["refs"][i] for i in keep]
            voice["pos"] = _stack(voice["pos"], np.asarray(embeddings, dtype=np.float32))
            voice["refs"] = voice["refs"] + refs
            self._trim(voice)
            self._save_voice(person_id, voice)
            person["sampleCount"] = len(voice["refs"])
            person["confirmed"] = int(person.get("confirmed", 0)) + 1
            if score is not None:
                data["history"].append({"person": person_id, "score": round(float(score), 3), "ok": True, "kind": kind})
                self._adapt(data)
            self._save_index(data)
            return person

    def remove_samples(self, person_id: str, meeting: str, cluster: int) -> None:
        """A label was taken back: forget the samples it added."""
        with self.lock:
            data = self._load_index()
            person = next((p for p in data["people"] if p["id"] == person_id), None)
            if person is None:
                return
            voice = self._load_voice(person_id)
            keep = [
                i
                for i, r in enumerate(voice["refs"])
                if not (r.get("meeting") == meeting and r.get("cluster") == cluster)
            ]
            if len(keep) == len(voice["refs"]):
                return
            voice["pos"] = voice["pos"][keep]
            voice["refs"] = [voice["refs"][i] for i in keep]
            self._save_voice(person_id, voice)
            person["sampleCount"] = len(voice["refs"])
            self._save_index(data)

    def hold(
        self, person_id: str, meeting: str, text: str, cluster: int, embeddings: np.ndarray, refs: list[dict]
    ) -> int:
        """A voice does not depend on the text of a meeting. The samples of a
        speaker who was named in a text that is not shown stay with the person,
        under the name of that text, so that they never mix with the speakers
        of the text that is shown."""
        with self.lock:
            data = self._load_index()
            person = self._find(data, person_id)
            voice = self._load_voice(person_id)
            name = f"{text}:{cluster}"
            if any(r.get("meeting") == meeting and r.get("cluster") == name for r in voice["refs"]):
                return 0
            count = min(len(embeddings), len(refs))
            voice["pos"] = _stack(voice["pos"], np.asarray(embeddings[:count], dtype=np.float32))
            voice["refs"] = voice["refs"] + [
                {"meeting": meeting, "cluster": name, "start": r["start"], "end": r["end"]} for r in refs[:count]
            ]
            self._trim(voice)
            self._save_voice(person_id, voice)
            person["sampleCount"] = len(voice["refs"])
            self._save_index(data)
            return count

    def release(self, person_id: str, meeting: str) -> None:
        """The person is named in the text that is shown: what hold() kept of
        this meeting is not needed any more."""
        with self.lock:
            data = self._load_index()
            person = next((p for p in data["people"] if p["id"] == person_id), None)
            if person is None:
                return
            voice = self._load_voice(person_id)
            keep = [i for i, r in enumerate(voice["refs"]) if not (r.get("meeting") == meeting and _held(r))]
            if len(keep) == len(voice["refs"]):
                return
            self._save_voice(person_id, {**voice, "pos": voice["pos"][keep], "refs": [voice["refs"][i] for i in keep]})
            person["sampleCount"] = len(keep)
            self._save_index(data)

    def reject(
        self, person_id: str, embeddings: np.ndarray, score: float | None = None, kind: str = "suggestion"
    ) -> None:
        """ "This is not them": remembered, so the same voice is not offered
        as this person again, and the thresholds become stricter."""
        with self.lock:
            data = self._load_index()
            person = self._find(data, person_id)
            voice = self._load_voice(person_id)
            centre = np.asarray(embeddings, dtype=np.float32).mean(axis=0, keepdims=True)
            centre /= max(1e-9, float(np.linalg.norm(centre)))
            voice["neg"] = _stack(voice["neg"], centre)[-50:]
            self._save_voice(person_id, voice)
            person["rejected"] = int(person.get("rejected", 0)) + 1
            if score is not None:
                data["history"].append(
                    {"person": person_id, "score": round(float(score), 3), "ok": False, "kind": kind}
                )
                self._adapt(data)
            self._save_index(data)

    # --- matching ---

    def match(self, embeddings: np.ndarray, exclude: set[str] | None = None) -> dict:
        """Compare one speaker's samples with everyone in the library.
        Returns {"personId", "score", "decision": "auto" | "suggest" | "none"}."""
        with self.lock:
            data = self._load_index()
            samples = np.asarray(embeddings, dtype=np.float32)
            if samples.ndim != 2 or len(samples) == 0:
                return {"personId": None, "score": 0.0, "decision": "none"}
            centre = samples.mean(axis=0)
            centre /= max(1e-9, float(np.linalg.norm(centre)))
            best, best_score, second = None, -1.0, -1.0
            for person in data["people"]:
                if exclude and person["id"] in exclude:
                    continue
                voice = self._load_voice(person["id"])
                if len(voice["refs"]) == 0:
                    continue
                score = _score(voice["pos"], samples, centre)
                if len(voice["neg"]) and float((voice["neg"] @ centre).max()) > max(score, 0.75):
                    continue  # this very voice was rejected for this person before
                if score > best_score:
                    second = best_score
                    best, best_score = person, score
                elif score > second:
                    second = score
            if best is None:
                return {"personId": None, "score": 0.0, "decision": "none"}
            auto = best.get("threshold") or data["autoThreshold"]
            decision = "none"
            if best_score >= auto and best_score - second >= 0.08:
                decision = "auto"
            elif best_score >= data["suggestThreshold"]:
                decision = "suggest"
            return {"personId": best["id"], "score": round(float(best_score), 3), "decision": decision}

    # --- internals ---

    @staticmethod
    def _find(data: dict, person_id: str) -> dict:
        for person in data["people"]:
            if person["id"] == person_id:
                return person
        raise KeyError(f"No person with id {person_id}")

    @staticmethod
    def _trim(voice: dict) -> None:
        """Keep the library varied: when it is full, drop the sample that is
        most like the others."""
        while len(voice["refs"]) > MAX_SAMPLES:
            similarity = voice["pos"] @ voice["pos"].T
            np.fill_diagonal(similarity, 0)
            drop = int(np.argmax(similarity.mean(axis=1)))
            voice["pos"] = np.delete(voice["pos"], drop, axis=0)
            del voice["refs"][drop]

    @staticmethod
    def _adapt(data: dict) -> None:
        """Thresholds start strict. A wrong automatic label makes them
        stricter at once; a run of confirmed suggestions just below the
        threshold, with no mistake in that range, relaxes it one small step."""
        auto = float(data["autoThreshold"])
        history = data["history"]
        last = history[-1]
        if not last["ok"] and last["score"] >= auto - 0.02:
            data["autoThreshold"] = round(min(AUTO_CEILING, last["score"] + 0.03), 3)
            return
        recent = [h for h in history[-60:] if auto - 0.08 <= h["score"] < auto]
        wrong_near = [h for h in history[-60:] if not h["ok"] and h["score"] >= auto - 0.10]
        if len([h for h in recent if h["ok"]]) >= RELAX_AFTER and not wrong_near:
            data["autoThreshold"] = round(max(AUTO_FLOOR, auto - RELAX_STEP), 3)
            # Start counting again for the next step.
            for h in recent:
                h["score"] = round(h["score"] - 1.0, 3)


def _held(ref: dict) -> bool:
    """Whether hold() kept this sample, for a text that is not shown."""
    return isinstance(ref.get("cluster"), str) and ":" in ref["cluster"]


def _stack(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    if a.size == 0:
        return np.asarray(b, dtype=np.float32).reshape(len(b), -1) if b.size else a
    if b.size == 0:
        return a
    return np.vstack([a, b]).astype(np.float32)


def _score(library: np.ndarray, samples: np.ndarray, centre: np.ndarray) -> float:
    """How well a speaker matches a person: the average of the three closest
    library samples to the speaker's centre, blended with how the speaker's
    own samples sit against the person's centre."""
    to_centre = np.sort(library @ centre)[::-1]
    top = float(to_centre[: min(3, len(to_centre))].mean())
    person_centre = library.mean(axis=0)
    person_centre /= max(1e-9, float(np.linalg.norm(person_centre)))
    spread = float((samples @ person_centre).mean())
    return 0.6 * top + 0.4 * spread
