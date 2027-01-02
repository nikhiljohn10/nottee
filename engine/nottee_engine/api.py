"""The engine's HTTP API for the hub. Loopback only, token required.

The hub starts the engine with NOTTEE_ENGINE_TOKEN in its environment and
sends that token with every request. Nothing else may talk to the engine.
"""

from __future__ import annotations

import argparse
import hmac
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np

from . import __version__, pipeline
from .audio_io import compress_track, track_path
from .common import ENGINE_DIR, log, models_present, query_gpu, read_json, stub_mode, write_json_atomic
from .people import People
from .recorder import Recorder, merge_parts
from .voices import MOST_PEOPLE

MAX_BODY = 2 * 1024 * 1024
# A transcription process is ended when it sends nothing for this long (it
# normally sends a sign of life every 10 seconds) ...
SILENT_LIMIT_S = float(os.environ.get("NOTTEE_JOB_SILENT_S") or 180)
# ... or when its progress has not moved for this long.
STALL_LIMIT_S = float(os.environ.get("NOTTEE_JOB_STALL_S") or 1200)


class Jobs:
    """Transcription jobs, one at a time, each in its own process."""

    def __init__(self):
        self.jobs: dict[str, dict] = {}
        self.queue: list[str] = []
        self.lock = threading.Lock()
        self.wake = threading.Event()
        self.child: subprocess.Popen | None = None
        self.counter = 0
        threading.Thread(target=self._worker, daemon=True).start()

    def add(self, spec: dict) -> dict:
        with self.lock:
            # Asking again for a meeting that is waiting or running returns that job.
            for job in self.jobs.values():
                if job["meetingId"] == spec.get("meetingId") and job["state"] in ("queued", "running"):
                    return self.public(job)
            self.counter += 1
            job = {
                "id": f"j{self.counter}",
                "meetingId": spec.get("meetingId", ""),
                "state": "queued",
                "progress": 0.0,
                "step": "Waiting",
                "error": "",
                "reason": "",
                "spec": spec,
                "createdAt": time.time(),
                "progressAt": time.time(),
                "heardAt": time.time(),
            }
            self.jobs[job["id"]] = job
            self.queue.append(job["id"])
        self.wake.set()
        return self.public(job)

    @staticmethod
    def public(job: dict) -> dict:
        out = {k: job[k] for k in ("id", "meetingId", "state", "progress", "step", "error", "reason")}
        # How long a running job has gone without getting further.
        out["stalledS"] = int(time.time() - job["progressAt"]) if job["state"] == "running" else 0
        return out

    def cancel(
        self, job_id: str, reason: str = "cancelled", error: str = "The transcription was stopped."
    ) -> dict | None:
        """Stop a job that is waiting or running. The audio is not touched."""
        with self.lock:
            job = self.jobs.get(job_id)
            if job is None:
                return None
            if job["state"] == "queued":
                self.queue = [k for k in self.queue if k != job_id]
                job["state"], job["reason"], job["error"] = "error", reason, error
            elif job["state"] == "running" and not job["reason"]:
                job["reason"], job["error"] = reason, error
                child = self.child
                if child is not None:
                    try:
                        child.kill()
                    except OSError:
                        pass
        return self.public(job)

    def _watch(self, job: dict, child: subprocess.Popen) -> None:
        """A transcription process that stops getting anywhere is ended, so
        that it cannot sit at one percentage for ever. Two signs: the process
        says nothing at all (it sends a sign of life every 10 seconds), or
        its progress does not move for a long time."""
        while child.poll() is None:
            time.sleep(1.0)
            now = time.time()
            silent, stuck = now - job["heardAt"], now - job["progressAt"]
            if silent > SILENT_LIMIT_S or stuck > STALL_LIMIT_S:
                minutes = max(1, round(max(silent if silent > SILENT_LIMIT_S else 0, stuck) / 60))
                log(f"job {job['id']} made no progress for {minutes} min at {job['progress']:.0%}: stopping it")
                self.cancel(
                    job["id"],
                    "stalled",
                    f"The transcription made no progress for {minutes} minutes "
                    f"(it stood at {round(job['progress'] * 100)}%) and was stopped.",
                )
                return

    def get(self, job_id: str) -> dict | None:
        job = self.jobs.get(job_id)
        return self.public(job) if job else None

    def all(self) -> list[dict]:
        return [self.public(j) for j in self.jobs.values() if j["state"] in ("queued", "running")]

    def _worker(self) -> None:
        while True:
            self.wake.wait()
            with self.lock:
                if not self.queue:
                    self.wake.clear()
                    continue
                job = self.jobs[self.queue.pop(0)]
            self._run(job)
            # Forget finished jobs after a while.
            with self.lock:
                old = [
                    k
                    for k, j in self.jobs.items()
                    if j["state"] in ("done", "error") and time.time() - j["createdAt"] > 3600
                ]
                for key in old:
                    del self.jobs[key]

    def _run(self, job: dict) -> None:
        job["state"] = "running"
        job["progressAt"] = job["heardAt"] = time.time()
        folder = Path(job["spec"]["dir"])
        job_file = folder / "job.json"
        module = "nottee_engine.regroup" if job["spec"].get("only") == "speakers" else "nottee_engine.pipeline"
        try:
            write_json_atomic(job_file, job["spec"])
            (folder / "result.json").unlink(missing_ok=True)
            env = dict(os.environ, PYTHONIOENCODING="utf-8", PYTHONDONTWRITEBYTECODE="1")
            # What the process writes to its error output is kept next to the
            # audio (transcribe.log, replaced on every run). When the process
            # dies without a word, that file and the last step are all there
            # is to say where it happened.
            log_file = folder / "transcribe.log"
            with open(log_file, "w", encoding="utf-8", errors="replace") as errors_out:
                self.child = subprocess.Popen(
                    [sys.executable, "-X", "faulthandler", "-m", module, str(job_file)],
                    cwd=str(ENGINE_DIR),
                    stdout=subprocess.PIPE,
                    stderr=errors_out,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    env=env,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
            threading.Thread(target=self._watch, args=(job, self.child), daemon=True).start()
            for line in self.child.stdout:
                try:
                    message = json.loads(line)
                except ValueError:
                    continue
                job["heardAt"] = time.time()
                if "progress" in message:
                    if message["progress"] != job["progress"] or message.get("step", "") != job["step"]:
                        job["progressAt"] = time.time()
                    job["progress"], job["step"] = message["progress"], message.get("step", "")
                if "error" in message:
                    job["error"] = message["error"]
            code = self.child.wait()
            if job["reason"]:
                job["state"] = "error"  # stopped on request or by the watchdog; the error says which
                (folder / "result.json").unlink(missing_ok=True)
            elif _result_complete(folder / "result.json"):
                # The work is done and its result is on disk. A process that
                # then ends badly (a native library failing while it is
                # unloaded) must not make the whole transcription run again.
                if code != 0:
                    log(
                        f"job {job['id']}: the transcription process ended with exit code "
                        f"{code & 0xFFFFFFFF:#010x} after writing its result; the result is used"
                    )
                job["error"], job["progress"], job["step"], job["state"] = "", 1.0, "Done", "done"
            else:
                # The state comes last: the hub may ask at any moment, and one
                # that sees "error" without a reason would not try again.
                if not job["error"]:
                    # The process died without reporting an error: a crash in
                    # one of the native libraries (GPU, audio, speaker models).
                    job["reason"] = "crashed"
                    said = _last_lines(log_file)
                    job["error"] = (
                        f"The transcription process crashed at {round(job['progress'] * 100)}%"
                        f"{' while: ' + job['step'] if job['step'] else ''} "
                        f"(exit code {code & 0xFFFFFFFF:#010x})."
                        f"{' Its last words: ' + said if said else ''}"
                    )
                    log(f"job {job['id']}: {job['error']}")
                job["state"] = "error"
        except Exception as error:
            job["error"], job["state"] = f"{type(error).__name__}: {error}", "error"
        finally:
            self.child = None
            job_file.unlink(missing_ok=True)

    def shutdown(self) -> None:
        child = self.child
        if child is not None:
            try:
                child.kill()
            except OSError:
                pass


def _result_complete(path: Path) -> bool:
    """True when a transcription left a whole, successful result. The file is
    written under another name and renamed, so it is never half there; this
    also checks that it says "ok" and holds the transcript."""
    result = read_json(path, None)
    return isinstance(result, dict) and result.get("ok") is True and isinstance(result.get("segments"), list)


def _last_lines(path: Path, count: int = 3, limit: int = 400) -> str:
    """The end of a transcription's error output, on one line."""
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
        lines = [line.strip() for line in text.splitlines() if line.strip()]
    except OSError:
        return ""
    return " | ".join(lines[-count:])[-limit:]


class Engine:
    def __init__(self, data_dir: Path, token: str):
        self.data_dir = Path(data_dir)
        self.token = token
        self.recorder = Recorder()
        self.people = People(self.data_dir / "people")
        self.jobs = Jobs()
        self.gpu = None
        self.gpu_at = 0.0
        self.started = time.time()

    def inside_data(self, raw: str) -> Path:
        """Only folders inside the data folder are accepted from the hub."""
        path = Path(raw).resolve()
        root = self.data_dir.resolve()
        if root != path and root not in path.parents:
            raise PermissionError("That folder is outside the nottee data folder.")
        return path

    def health(self) -> dict:
        if time.time() - self.gpu_at > 30:
            self.gpu, self.gpu_at = (None if stub_mode() else query_gpu()), time.time()
        return {
            "ok": True,
            "name": "nottee-engine",
            "version": __version__,
            "stub": stub_mode(),
            "gpu": self.gpu,
            "models": models_present(),
            "recorder": self.recorder.status(),
            "jobs": self.jobs.all(),
            "uptimeS": int(time.time() - self.started),
        }

    # Each handler takes the parsed JSON body and returns a JSON-able value.
    def route(self, method: str, parts: list[str], body: dict):
        recorder, people = self.recorder, self.people
        if method == "GET":
            if parts == ["health"]:
                return self.health()
            if parts == ["devices"]:
                return recorder.devices()
            if parts == ["record", "status"]:
                return recorder.status()
            if len(parts) == 3 and parts[0] == "people" and parts[2] == "samples":
                return {"samples": people.samples(parts[1])}
            if len(parts) == 2 and parts[0] == "jobs":
                job = self.jobs.get(parts[1])
                if job is None:
                    raise KeyError("No such job")
                return job
            raise LookupError("Not found")

        if parts == ["record", "start"]:
            return recorder.start(
                str(body["meetingId"]),
                self.inside_data(body["dir"]),
                str(body.get("mic") or ""),
                str(body.get("system") or ""),
                str(body.get("startedAt") or ""),
            )
        if parts == ["record", "stop"]:
            return recorder.stop()
        if parts == ["record", "recover"]:
            # Join whatever parts a recording left behind (the engine or the
            # hub went away before it was closed) and say what is there.
            folder = self.inside_data(body["dir"])
            if (
                recorder.mode == "recording"
                and recorder.folder is not None
                and Path(recorder.folder).resolve() == Path(folder).resolve()
            ):
                raise ValueError("That meeting is being recorded.")
            if not Path(folder).is_dir():
                return {"present": [], "durationMs": 0}
            return merge_parts(Path(folder))
        if parts == ["monitor"]:
            if body.get("on"):
                if recorder.mode == "recording":
                    return recorder.status()
                return recorder.start("", None, str(body.get("mic") or ""), str(body.get("system") or ""), monitor=True)
            if recorder.mode == "monitor":
                recorder.stop()
            return recorder.status()
        if len(parts) == 3 and parts[0] == "jobs" and parts[2] == "cancel":
            job = self.jobs.cancel(parts[1])
            if job is None:
                raise KeyError("No such job")
            return job
        if parts == ["jobs"]:
            spec = dict(body)
            # The model's name becomes a folder name under data/models.
            if spec.get("model") and not re.fullmatch(r"[A-Za-z0-9._-]+", str(spec["model"])):
                raise ValueError("Not a model name")
            if spec.get("speakers") is not None:
                spec["speakers"] = max(1, min(MOST_PEOPLE, int(spec["speakers"])))
            spec["dir"] = str(self.inside_data(body["dir"]))
            spec["peopleDir"] = str(self.data_dir / "people")
            return self.jobs.add(spec)

        if parts == ["people", "merge"]:
            return people.merge(str(body["from"]), str(body["to"]))
        if parts == ["thresholds"]:
            return people.set_thresholds(body.get("auto"), body.get("suggest"))
        if len(parts) == 2 and parts[0] == "people":
            kwargs = {}
            if "threshold" in body:
                kwargs["threshold"] = body["threshold"]
            return people.update(parts[1], body.get("name"), **kwargs)
        if len(parts) == 3 and parts[0] == "people" and parts[2] == "delete":
            # First the samples in the meetings: when one of them cannot be
            # written the person is still there, and deleting can be repeated.
            for one in body.get("voices", []):
                pipeline.forget_clusters(self.inside_data(one["dir"]), one["clusters"], _text_name(one.get("version")))
            people.delete(parts[1])
            return {"ok": True}

        if parts == ["label"]:
            # Name a speaker of a meeting: their voice samples join the person.
            folder = self.inside_data(body["dir"])
            cluster = int(body["cluster"])
            person = (
                people.create(body["name"])
                if body.get("name")
                else people._find(people._load_index(), str(body["personId"]))
            )
            previous = body.get("previousPersonId")
            if previous and previous != person["id"]:
                people.remove_samples(str(previous), str(body["meetingId"]), cluster)
            embeddings, refs = pipeline.load_cluster(folder, cluster)
            if embeddings is not None and len(embeddings):
                refs = [
                    {"meeting": str(body["meetingId"]), "cluster": cluster, "start": r["start"], "end": r["end"]}
                    for r in refs[: len(embeddings)]
                ]
                person = people.add_samples(
                    person["id"], embeddings, refs, body.get("score"), body.get("kind") or "manual"
                )
            return {"person": person, "samplesAdded": 0 if embeddings is None else len(embeddings)}
        if parts == ["unlabel"]:
            people.remove_samples(str(body["personId"]), str(body["meetingId"]), int(body["cluster"]))
            return {"ok": True}
        if parts == ["reject"]:
            folder = self.inside_data(body["dir"])
            embeddings, _ = pipeline.load_cluster(folder, int(body["cluster"]))
            if embeddings is not None and len(embeddings):
                people.reject(str(body["personId"]), embeddings, body.get("score"), body.get("kind") or "suggestion")
            if body.get("wasLabelled"):
                people.remove_samples(str(body["personId"]), str(body["meetingId"]), int(body["cluster"]))
            return {"ok": True}
        if parts == ["clusters", "merge"]:
            pipeline.merge_clusters(self.inside_data(body["dir"]), int(body["from"]), int(body["to"]))
            return {"ok": True}
        if parts == ["clusters", "teach"]:
            # The owner said who speaks in a stretch: the voice samples follow.
            spec = {
                "dir": str(self.inside_data(body["dir"])),
                "to": None if body["to"] is None else int(body["to"]),
                "spans": [{"start": float(s["start"]), "end": float(s["end"])} for s in body["spans"]],
                "overlaps": body.get("overlaps") or [],
            }
            answer = _own_process("nottee_engine.teach", [], "Listening to the part", json.dumps(spec))
            return {k: answer[k] for k in ("changed", "samples", "learned")}
        if parts == ["listen"]:
            # One part that the owner selected is heard again by Whisper.
            if body.get("model") and not re.fullmatch(r"[A-Za-z0-9._-]+", str(body["model"])):
                raise ValueError("Not a model name")
            spec = {k: body.get(k) for k in ("model", "computeType", "task", "language", "hints")}
            spec |= {
                "track": "mic" if body.get("track") == "mic" else "system",
                "dir": str(self.inside_data(body["dir"])),
                "start": float(body["start"]),
                "end": float(body["end"]),
            }
            answer = _own_process("nottee_engine.second", [], "Listening again", json.dumps(spec))
            return {k: answer[k] for k in ("options", "sure")}
        if parts == ["undo", "keep"]:
            return people.keep(self.inside_data(body["dir"]))
        if parts == ["undo", "restore"]:
            return people.put_back(str(body["token"]), self.inside_data(body["dir"]), int(body["rev"]))
        if parts == ["match"]:
            return {
                "matches": pipeline.match_clusters(self.inside_data(body["dir"]), people, body.get("rejected")),
                "rev": people.summary()["rev"],
            }
        if parts == ["overlaps"]:
            # Where two people talk at once in a meeting that is already
            # transcribed. The work is done by a process of its own.
            folder = self.inside_data(body["dir"])
            answer = _own_process("nottee_engine.overlap", [str(folder)], "The search for two voices")
            return {"overlaps": answer["overlaps"]}
        if parts == ["clip"]:
            # A piece of a recording as a file, for the owner to keep.
            spec = {
                "dir": str(self.inside_data(body["dir"])),
                "out": str(self.inside_data(body["out"])),
                "track": str(body["track"]),
                "format": str(body["format"]),
                "spans": body["spans"],
                "clean": bool(body.get("clean")),
                "mutes": body.get("mutes") or [],
            }
            answer = _own_process("nottee_engine.clip", [], "The export", json.dumps(spec))
            return {"seconds": answer["seconds"], "bytes": answer["bytes"]}
        if parts == ["import"]:
            # A file the owner chose becomes the recording of a new meeting.
            spec = {"file": str(self.inside_data(body["file"])), "dir": str(self.inside_data(body["dir"]))}
            answer = _own_process("nottee_engine.importer", [], "Reading the file", json.dumps(spec))
            return {"durationMs": answer["durationMs"], "damaged": answer["damaged"]}
        if parts == ["split"]:
            pieces = [
                {
                    "dir": str(self.inside_data(p["dir"])),
                    "start": float(p["start"]),
                    "end": float(p["end"]),
                    "startedAt": str(p.get("startedAt") or ""),
                }
                for p in body["parts"]
            ]
            spec = {"dir": str(self.inside_data(body["dir"])), "parts": pieces}
            answer = _own_process("nottee_engine.splitter", [], "Splitting the recording", json.dumps(spec))
            return {"parts": answer["parts"]}
        if parts == ["voices", "hold"]:
            text, cluster = _text_name(body["text"]), int(body["cluster"])
            embeddings, refs = pipeline.load_cluster(self.inside_data(body["dir"]), cluster, text)
            if embeddings is None or not len(embeddings):
                return {"samples": 0}
            meeting = str(body["meetingId"])
            return {"samples": people.hold(str(body["personId"]), meeting, text, cluster, embeddings, refs)}
        if parts == ["voices", "release"]:
            people.release(str(body["personId"]), str(body["meetingId"]))
            return {"ok": True}
        if parts == ["voices", "split"]:
            people.follow_split(str(body["meeting"]), body["parts"])
            return {"ok": True}
        if parts == ["voices", "join"]:
            people.follow_join(str(body["meeting"]), body["parts"], body["names"])
            return {"ok": True}
        if parts == ["compress"]:
            folder = self.inside_data(body["dir"])
            done = [r for r in (compress_track(folder, name) for name in ("mic", "system")) if r]
            return {
                "compressed": done,
                "files": {
                    name: (track_path(folder, name).name if track_path(folder, name) else None)
                    for name in ("mic", "system")
                },
            }
        raise LookupError("Not found")


def _text_name(value) -> str:
    """The name of a text of a meeting: it becomes part of a file name."""
    text = str(value or "")
    if text and not re.fullmatch(r"[A-Za-z0-9]+([._-][A-Za-z0-9]+)*", text):
        raise ValueError("No such text")
    return text


def _own_process(module: str, args: list[str], what: str, stdin: str = "") -> dict:
    """Run a module of the engine as a process of its own and return the JSON
    of its last line. The work stays out of the process that records."""
    done = subprocess.run(
        [sys.executable, "-m", module, *args],
        cwd=str(ENGINE_DIR),
        input=stdin,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=900,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        check=False,
    )
    try:
        answer = json.loads(done.stdout.strip().splitlines()[-1])
    except (IndexError, ValueError):
        answer = {"ok": False, "error": f"{what} ended with exit code {done.returncode} and no answer."}
    if not answer.get("ok"):
        raise ValueError(answer.get("error") or f"{what} failed.")
    return answer


class ExclusiveServer(ThreadingHTTPServer):
    """The engine's port belongs to the engine alone. Python's server asks
    Windows to share the address by default; then another program on this PC
    could listen on the same port and receive the hub's requests."""

    allow_reuse_address = False

    def server_bind(self) -> None:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def make_handler(engine: Engine, port: int):
    class Handler(BaseHTTPRequestHandler):
        server_version = "nottee-engine"
        protocol_version = "HTTP/1.1"

        def log_message(self, *args) -> None:
            pass

        def _send(self, status: int, data) -> None:
            payload = json.dumps(data, ensure_ascii=False, default=_plain).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(payload)

        def _handle(self, method: str) -> None:
            host = (self.headers.get("Host") or "").lower()
            if host not in (f"127.0.0.1:{port}", f"localhost:{port}"):
                return self._send(403, {"error": "Unexpected Host header"})
            # A browser always sends Origin on cross-site requests; the hub never does.
            if self.headers.get("Origin"):
                return self._send(403, {"error": "Browsers may not call the engine"})
            given = self.headers.get("X-Nottee-Token") or ""
            # Compared as bytes: two texts cannot be compared when one holds
            # a character outside ASCII.
            if not hmac.compare_digest(given.encode("utf-8", "replace"), engine.token.encode("utf-8")):
                return self._send(403, {"error": "Wrong or missing token"})
            body = {}
            if method == "POST":
                try:
                    length = int(self.headers.get("Content-Length") or 0)
                except ValueError:
                    length = -1
                if length < 0:
                    return self._send(400, {"error": "Content-Length is not a length"})
                if length > MAX_BODY:
                    return self._send(413, {"error": "Request too large"})
                if length:
                    try:
                        body = json.loads(self.rfile.read(length).decode("utf-8"))
                    except ValueError:
                        return self._send(400, {"error": "Body is not valid JSON"})
                if not isinstance(body, dict):
                    return self._send(400, {"error": "Body must be a JSON object"})
            parts = [p for p in self.path.split("?")[0].split("/") if p]
            try:
                if method == "POST" and parts == ["shutdown"]:
                    self._send(200, {"ok": True})
                    threading.Thread(target=_shutdown, args=(engine, self.server), daemon=True).start()
                    return None
                return self._send(200, engine.route(method, parts, body))
            except LookupError as error:
                return self._send(404, {"error": str(error).strip("'\"") or "Not found"})
            except PermissionError as error:
                return self._send(403, {"error": str(error)})
            except (ValueError, TypeError) as error:
                return self._send(400, {"error": str(error)})
            except Exception as error:
                log(f"{method} {self.path}: {type(error).__name__}: {error}")
                return self._send(500, {"error": f"{type(error).__name__}: {error}"})

        def do_GET(self) -> None:
            self._handle("GET")

        def do_POST(self) -> None:
            self._handle("POST")

    return Handler


def _plain(value):
    if isinstance(value, (np.floating, np.integer)):
        return value.item()
    if isinstance(value, np.ndarray):
        return value.tolist()
    if isinstance(value, Path):
        return str(value)
    raise TypeError(f"Cannot send {type(value).__name__}")


def _shutdown(engine: Engine, server) -> None:
    try:
        engine.recorder.stop()
    except Exception as error:
        log(f"stopping the recorder: {error}")
    engine.jobs.shutdown()
    server.shutdown()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="nottee_engine")
    parser.add_argument("--port", type=int, default=4318)
    parser.add_argument("--data", required=True, help="the nottee data folder")
    args = parser.parse_args(argv)
    token = os.environ.get("NOTTEE_ENGINE_TOKEN") or ""
    if len(token) < 16:
        log("NOTTEE_ENGINE_TOKEN is missing. The engine is started by the nottee hub, not by hand.")
        return 2
    engine = Engine(Path(args.data), token)
    server = ExclusiveServer(("127.0.0.1", args.port), make_handler(engine, args.port))
    server.daemon_threads = True
    log(f"listening on 127.0.0.1:{args.port}{' (stand-in models)' if stub_mode() else ''}")
    # If the hub goes away without saying goodbye, stop too: an engine nobody
    # controls must not keep a recording running.
    # The hub gives its own process id. (The parent of this process is not
    # the hub: engine\.venv\Scripts\python.exe is a launcher that starts the
    # real Python as its child, so the parent is that launcher.)
    try:
        parent = int(os.environ.get("NOTTEE_ENGINE_HUB_PID") or 0) or os.getppid()
    except ValueError:
        parent = os.getppid()

    def watch_parent() -> None:
        while True:
            time.sleep(5)
            if not _process_exists(parent):
                log("the hub is gone; stopping")
                _shutdown(engine, server)
                return

    if os.environ.get("NOTTEE_ENGINE_WATCH_PARENT") == "1":
        threading.Thread(target=watch_parent, daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        _shutdown(engine, server)
    return 0


def _process_exists(pid: int) -> bool:
    if sys.platform == "win32":
        import ctypes

        handle = ctypes.windll.kernel32.OpenProcess(0x1000, False, pid)
        if not handle:
            return False
        code = ctypes.c_ulong()
        ok = ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(code))
        ctypes.windll.kernel32.CloseHandle(handle)
        return bool(ok) and code.value == 259
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False
