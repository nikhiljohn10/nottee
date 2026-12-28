"""Records the microphone and the computer's output as two separate tracks.

Both tracks are placed on one clock, converted to 16 kHz mono and written as
FLAC while the meeting runs. A source that is silent, missing or lost is
reported as a warning in the status; the recorder never carries on silently.
"""

from __future__ import annotations

import os
import re
import shutil
import threading
import time
from pathlib import Path

import numpy as np

from .audio_io import MonoResampler, Source, get_backend
from .common import TARGET_RATE, db, log, read_json, write_json_atomic
from .tracks import PEAK_BLOCK, PEAKS_PER_SECOND, check, read_blocks, silence, write_flac

RECENT_PEAKS = 4 * PEAKS_PER_SECOND  # how many the status hands out, for the live waveform
SIGNAL_DB = -50.0  # a block louder than this counts as sound
SILENT_AFTER_S = 60.0  # warn when a track had no sound in its first minute
# Warn when the computer's sound was there and then stays away this long. When
# the owner plugs in a headset, Windows plays through it, but this recording
# keeps listening to the device it opened: that track is silence from then on.
# (The microphone is left out: it is quiet for as long as the owner listens.)
QUIET_AFTER_S = 300.0
QUIET_TRACKS = ("system",)
MIC_LOST_AFTER_S = 3.0  # a microphone always delivers; this long without data means it is gone
REOPEN_EVERY_S = 5.0
LOW_DISK_BYTES = 2 * 1024**3
STOP_DISK_BYTES = 200 * 1024**2
TRACKS = ("mic", "system")
# A chunk that arrives late is held back this long before silence is put in
# front of it. A chunk is late either because sound is really missing (a
# loopback device delivers nothing while nothing plays) or because this
# program got to it late; then the chunks that waited in the device follow at
# once and nothing is missing. On a real recording of 88 minutes (measured on
# 24 December 2026) the second case put 100 ms of silence into the microphone
# track 90 times, and each time moved that track against the other one.
HOLD_S = 0.3
# How often Windows is asked which playback device is the default. A track
# that records "the default" moves to the new one when it changes (a headset
# plugged in during the meeting); a device the owner chose by name is kept.
FOLLOW_EVERY_S = 3.0
FOLLOW_TRACKS = ("system",)
PART_NAME = re.compile(r"^(?:mic|system)\.part(\d+)\.flac$")
MERGE_LOCK = threading.Lock()
EMPTY_PART_BYTES = 16384  # a FLAC file with a header and no audio is far smaller


class Track:
    """One source, its place on the timeline, its file and its levels."""

    def __init__(self, name: str, folder: Path | None, part: int):
        self.name = name
        self.source: Source | None = None
        self.device = ""
        self.resampler: MonoResampler | None = None
        self.file = None
        self.path = folder / f"{name}.part{part}.flac" if folder else None
        self.pos = 0  # frames placed so far, at the source rate
        self.written = 0  # frames written, at 16 kHz
        self.peaks: list[int] = []
        self.remainder = np.zeros(0, dtype=np.int16)
        self.level = 0.0  # loudest sample of the last moment, 0..1
        self.heard_at: float | None = None
        self.attached_at = 0.0  # when the source in use was opened
        self.last_chunk_at: float | None = None
        self.last_chunk_real = time.perf_counter()
        self.gaps = 0
        self.followed = 0  # how often the track moved to a new default device
        self.held: list[np.ndarray] = []  # late chunks waiting for the decision
        self.held_frames = 0
        self.held_since = 0.0
        self.held_lag = 0  # the smallest lag seen while holding, in frames
        self.loudest = 0
        self.state = "absent"  # ok | silent | lost | absent | off
        self.open_error = ""
        self.last_reopen = 0.0

    def attach(self, source: Source, now: float, t0: float) -> None:
        """Start using a (new) source. After a device change the timeline
        continues at the current clock time."""
        self._release(False)
        self.source = source
        self.device = source.name
        self.attached_at = now
        if self.resampler is not None:
            self._write(self.resampler.flush())
        self.resampler = MonoResampler(source.rate, source.channels)
        self.pos = max(0, int((now - t0) * source.rate))
        self.last_chunk_at = now
        self.last_chunk_real = time.perf_counter()
        want = int((now - t0) * TARGET_RATE)
        if want > self.written:
            self._write(np.zeros(want - self.written, dtype=np.int16))

    def _write(self, mono: np.ndarray) -> None:
        if len(mono) == 0:
            return
        self.written += len(mono)
        if self.file is not None:
            # No flush here on purpose. Flushing waits for the disk, and a
            # wait of a tenth of a second in this loop shifts the track
            # against the other one (measured: echo removal got worse). What
            # was written reaches Windows as it is encoded, so a part file
            # survives the engine being ended; merge_parts() reads such a
            # file as far as it goes.
            self.file.write(mono)
        data = np.concatenate([self.remainder, mono]) if len(self.remainder) else mono
        usable = (len(data) // PEAK_BLOCK) * PEAK_BLOCK
        if usable:
            blocks = np.abs(data[:usable].astype(np.int32)).reshape(-1, PEAK_BLOCK).max(axis=1)
            self.peaks.extend(int(v) for v in blocks)
        self.remainder = data[usable:]

    def _feed(self, block: np.ndarray) -> None:
        self._write(self.resampler.process(block))

    def pad(self, frames: int) -> None:
        """Silence of `frames` at the source rate, in pieces to bound memory."""
        channels = self.source.channels
        while frames > 0:
            n = min(frames, self.source.rate)
            self._feed(np.zeros((n, channels), dtype=np.int16))
            self.pos += n
            frames -= n

    def _place(self, block: np.ndarray) -> None:
        self.loudest = max(self.loudest, int(np.max(np.abs(block.astype(np.int32)))))
        self._feed(block)
        self.pos += len(block)

    def _release(self, missing: bool) -> None:
        """Write the chunks that were held back. `missing`: the device did
        not catch up, so the time before them is filled with silence."""
        held, lag = self.held, self.held_lag
        self.held, self.held_frames = [], 0
        if not held or self.resampler is None:
            return
        if missing and lag > 0:
            self.pad(lag)
            self.gaps += 1
        for block in held:
            self._place(block)

    def drain(self, now: float, t0: float, slack_s: float = 2.0) -> None:
        """Place the chunks that arrived on the timeline. A loopback device
        delivers nothing while nothing plays, and device clocks drift, so each
        chunk is checked against the wall clock: missing time becomes silence,
        surplus samples are dropped. A late chunk alone proves nothing (see
        HOLD_S): the decision waits for the chunks after it."""
        source = self.source
        if source is None:
            return
        rate, channels = source.rate, source.channels
        tolerance = int(rate * 0.1)
        self.loudest = 0
        for arrived, data in source.take():
            block = np.frombuffer(data, dtype=np.int16)
            n = len(block) // channels
            if n == 0:
                continue
            block = block[: n * channels].reshape(n, channels)
            self.last_chunk_at = arrived
            self.last_chunk_real = time.perf_counter()
            start_by_clock = int(round((arrived - t0) * rate)) - n
            lag = start_by_clock - (self.pos + self.held_frames)
            if self.held:
                self.held.append(block)
                self.held_frames += n
                self.held_lag = min(self.held_lag, lag)
                if lag <= tolerance // 2:
                    self._release(False)  # the device caught up: nothing is missing
                elif arrived - self.held_since >= HOLD_S:
                    self._release(True)  # still behind: sound is missing
            elif lag > tolerance:
                self.held, self.held_frames = [block], n
                self.held_since, self.held_lag = arrived, lag
            elif -lag > rate // 4:
                block = block[min(n, -lag) :]
                if len(block):
                    self._place(block)
            else:
                self._place(block)
        if self.held and now - self.held_since >= HOLD_S:
            self._release(self.held_lag > tolerance // 2)
        # Nothing arrived for a while: keep the file in step with the clock.
        # The wait is generous, so a short stall of this program is never
        # mistaken for silence (that would shift the track).
        behind = int((now - t0 - slack_s) * rate) - self.pos
        if behind > tolerance and not self.held:
            self.pad(behind)
        self.level = self.loudest / 32768.0
        if db(self.level) > SIGNAL_DB:
            self.heard_at = now

    def close(self) -> None:
        self._release(False)
        if self.resampler is not None:
            self._write(self.resampler.flush())
        if self.file is not None:
            self.file.close()
            self.file = None


class Recorder:
    """At most one recording, or one monitor (levels only, nothing written)."""

    def __init__(self):
        self.backend = None
        self.lock = threading.RLock()
        self.thread: threading.Thread | None = None
        self.running = False
        self.mode = "idle"  # idle | recording | monitor
        self.meeting_id = ""
        self.folder: Path | None = None
        self.tracks: dict[str, Track] = {}
        self.wanted = {"mic": "", "system": ""}
        self.t0 = 0.0
        self.started_wall = ""
        self.offset_s = 0.0
        self.part = 1
        self.stop_reason = ""
        self.disk_warning = ""
        self.default_seen: dict[str, str] = {}  # the default device each followed track records
        self.default_now: dict[str, str] = {}  # what the watcher last read from Windows
        self.last_disk_check = 0.0

    def _backend(self):
        if self.backend is None:
            self.backend = get_backend()
        return self.backend

    def _speed(self) -> float:
        """1 for real devices. The fake devices of the tests can run faster
        than real time; waiting times are stretched to match."""
        return max(1.0, float(getattr(self._backend(), "speed", 1.0)))

    def devices(self) -> dict:
        with self.lock:
            backend = self._backend()
            if self.mode == "idle":
                backend.refresh()
            return backend.devices()

    # --- start and stop ---

    def start(
        self,
        meeting_id: str,
        folder: Path | None,
        mic: str = "",
        system: str = "",
        started_at: str = "",
        monitor: bool = False,
    ) -> dict:
        with self.lock:
            if self.mode == "recording":
                if not monitor and self.meeting_id == meeting_id:
                    return self.status()
                raise RuntimeError(f"already recording meeting {self.meeting_id}")
            if self.mode == "monitor":
                self._stop_locked()
            backend = self._backend()
            backend.refresh()
            try:
                return self._start_locked(backend, meeting_id, folder, mic, system, started_at, monitor)
            except Exception:
                # Nothing half-started may stay behind: a recorder that says
                # "recording" with no capture running would refuse every
                # later meeting and show no warning.
                self._abandon_start()
                raise

    def _abandon_start(self) -> None:
        self.running = False
        for track in self.tracks.values():
            try:
                if track.source is not None:
                    track.source.stop()
                if track.file is not None:
                    track.file.close()
                    track.file = None
                if track.path is not None and track.path.is_file() and track.path.stat().st_size < 4096:
                    track.path.unlink()  # an empty part, nothing was recorded into it
            except Exception:
                pass
        self.mode = "idle"
        self.tracks = {}
        self.meeting_id = ""

    def _start_locked(
        self, backend, meeting_id: str, folder: Path | None, mic: str, system: str, started_at: str, monitor: bool
    ) -> dict:
        self.mode = "monitor" if monitor else "recording"
        self.meeting_id = "" if monitor else meeting_id
        self.folder = None if monitor else Path(folder)
        self.wanted = {"mic": mic, "system": system}
        self.stop_reason = ""
        self.disk_warning = ""
        self.offset_s = 0.0
        self.part = 1
        meta = {}
        if self.folder is not None:
            self.folder.mkdir(parents=True, exist_ok=True)
            meta = read_json(self.folder / "recording.json", {}) or {}
            # A meeting that is joined again continues the same recording:
            # the new part starts where the wall clock says it belongs.
            if meta.get("startedAt") and meta.get("parts"):
                self.part = len(meta["parts"]) + 1
                began = _parse_time(meta["startedAt"])
                self.offset_s = max(0.0, time.time() - began) if began else 0.0
                # Never on top of what is already recorded.
                self.offset_s = max(self.offset_s, float(meta.get("recordedS") or 0.0))
                self.started_wall = meta["startedAt"]
            else:
                self.started_wall = started_at or _now_iso()
                meta = {"startedAt": self.started_wall, "parts": []}
            meta["parts"].append({"part": self.part, "offsetS": round(self.offset_s, 3)})
            write_json_atomic(self.folder / "recording.json", meta)
        else:
            self.started_wall = _now_iso()

        self.t0 = backend.clock()
        self.tracks = {}
        self.default_seen = {name: self._default_id(backend, name) for name in TRACKS}
        self.default_now = dict(self.default_seen)
        for name in TRACKS:
            track = Track(name, self.folder, self.part)
            self.tracks[name] = track
            self._open_source(track, first=True)
            if track.path is not None:
                import soundfile as sf

                track.file = sf.SoundFile(
                    str(track.path), mode="w", samplerate=TARGET_RATE, channels=1, format="FLAC", subtype="PCM_16"
                )
        self.running = True
        self.thread = threading.Thread(target=self._loop, daemon=True)
        self.thread.start()
        threading.Thread(target=self._watch_default, args=(self.thread,), daemon=True).start()
        log(f"{self.mode} started", meeting_id, {n: t.device or t.open_error for n, t in self.tracks.items()})
        return self.status()

    def _open_source(self, track: Track, first: bool = False) -> None:
        if self.wanted[track.name] == "none":
            track.state = "off"  # the owner chose not to record this source
            return
        backend = self._backend()
        now = backend.clock()
        track.last_reopen = now
        try:
            source = backend.open(track.name, self.wanted[track.name])
        except Exception as error:
            source = None
            track.open_error = f"{type(error).__name__}: {error}"
        if source is None:
            track.state = "absent" if first else "lost"
            track.open_error = track.open_error or "no device"
            return
        source.start()
        if source.error:
            track.open_error = source.error
            track.state = "absent" if first else "lost"
            return
        track.open_error = ""
        track.attach(source, now if not first else self.t0, self.t0)
        track.state = "ok"

    @staticmethod
    def _default_id(backend, name: str) -> str:
        try:
            return str(backend.default_id(name) or "")
        except Exception:
            return ""

    def _watch_default(self, loop: threading.Thread) -> None:
        """Asks which device is the default, away from the capture loop: the
        question takes a few milliseconds, and a wait there moves a track."""
        backend = self._backend()
        while self.running and self.thread is loop:
            time.sleep(FOLLOW_EVERY_S / max(1.0, getattr(backend, "speed", 1.0)))
            for name in TRACKS:
                self.default_now[name] = self._default_id(backend, name)

    def _follow_default(self) -> None:
        """Move to the new default device when Windows changed it. All
        sources are opened again: the device list is only read anew while no
        stream is open. Each track's timeline continues at the clock, so the
        moment of the change is silence of the right length in both.

        The same is done for a track that has no device (it disappeared, or
        there was none): without a new device list a device that was plugged
        in since, or that came back under another name, is never found. It
        is done only when Windows names another default, not every few
        seconds, because it interrupts the other track for a moment."""
        moved, found = [], []
        for name, track in self.tracks.items():
            now_id = self.default_now.get(name)
            if track.state in ("off", "failed"):
                continue
            if track.source is None and not now_id:
                self.default_seen[name] = ""  # no device at all: whatever comes next is new
            elif now_id and now_id != self.default_seen.get(name):
                if track.source is None:
                    found.append(name)
                elif name in FOLLOW_TRACKS and self.wanted[name] == "":
                    moved.append(name)
        if not moved and not found:
            return
        backend = self._backend()
        for track in self.tracks.values():
            if track.source is not None:
                track._release(False)
                try:
                    track.source.stop()
                except Exception:
                    pass
                track.source = None
        try:
            backend.refresh()
        except Exception as error:
            log(f"device list: {type(error).__name__}: {error}")
        for name in moved + found:
            self.default_seen[name] = self.default_now[name]
        for track in self.tracks.values():
            if track.state in ("off", "failed"):
                continue
            before = track.device
            self._open_source(track)
            if track.name in found:
                log(
                    f"{track.name}: a device appeared: {track.device if track.source is not None else 'none that could be opened'}"
                )
            if track.name in moved:
                track.followed += 1
                log(
                    f"{track.name}: the default device changed from {before or 'none'} to "
                    f"{track.device if track.source is not None else 'none that could be opened'}"
                )

    def _loop(self) -> None:
        backend = self._backend()
        while self.running:
            time.sleep(0.1 / max(1.0, getattr(backend, "speed", 1.0)))
            with self.lock:
                if not self.running:
                    break
                now = backend.clock()
                for track in self.tracks.values():
                    try:
                        self._service(track, now)
                    except Exception as error:
                        self._track_failed(track, error)
                try:
                    self._follow_default()
                except Exception as error:
                    log(f"following the default device: {type(error).__name__}: {error}")
                try:
                    self._check_disk(now)
                except Exception as error:
                    log(f"disk check: {type(error).__name__}: {error}")

    def _track_failed(self, track: Track, error: Exception) -> None:
        """Writing this track failed (a full disk, a file taken away). Stop
        taking sound for it, so nothing piles up in memory, and say so in the
        status: the other track and the loop carry on."""
        if track.state == "failed":
            return
        track.open_error = f"{type(error).__name__}: {error}"
        log(f"{track.name}: recording of this track stopped: {track.open_error}")
        try:
            if track.source is not None:
                track.source.stop()
        except Exception:
            pass
        track.source = None
        track.held, track.held_frames = [], 0
        track.level = 0.0
        track.state = "failed"

    def _service(self, track: Track, now: float) -> None:
        if track.state == "failed":
            return
        source = track.source
        if source is not None:
            try:
                track.drain(now, self.t0, 2.0 * self._speed())
            except Exception as error:
                log(f"{track.name}: {type(error).__name__}: {error}")
                source.error = source.error or str(error)
            lost = not source.alive()
            # A microphone always delivers. (The second condition only matters
            # for the fast fake devices of the tests, where three seconds on
            # the recording clock are a blink of real time.)
            if (
                track.name == "mic"
                and track.last_chunk_at is not None
                and now - track.last_chunk_at > MIC_LOST_AFTER_S
                and time.perf_counter() - track.last_chunk_real > min(MIC_LOST_AFTER_S, 0.6)
            ):
                lost = True
            if lost:
                source.stop()
                track._release(False)
                track.source = None
                track.state = "lost"
                track.level = 0.0
                log(f"{track.name} source lost: {track.device}")
        if track.state in ("off", "failed"):
            return
        if track.source is None:
            # Keep the file in step with the clock while the source is away,
            # and look for it (or the new default device) every few seconds.
            if track.resampler is not None:
                want = int((now - self.t0 - 2.0 * self._speed()) * TARGET_RATE)
                if want > track.written:
                    track._write(np.zeros(want - track.written, dtype=np.int16))
            if now - track.last_reopen >= REOPEN_EVERY_S and self._backend().name != "fake":
                self._open_source(track)
            return
        elapsed = now - self.t0
        if track.heard_at is None:
            silent = elapsed >= SILENT_AFTER_S
        else:
            # There was sound, and now there has been none for a long time
            # (counted from when the device was opened again, if it was away).
            silent = track.name in QUIET_TRACKS and now - max(track.heard_at, track.attached_at) >= QUIET_AFTER_S
        if silent:
            track.state = "silent"
        elif track.state in ("silent", "ok"):
            track.state = "ok"

    def _check_disk(self, now: float) -> None:
        if self.folder is None or now - self.last_disk_check < 15:
            return
        self.last_disk_check = now
        try:
            free = shutil.disk_usage(self.folder).free
        except OSError:
            return
        if free < STOP_DISK_BYTES:
            self.stop_reason = "The disk is full. The recording was stopped to keep what was recorded."
            self.running = False
            threading.Thread(target=self.stop, daemon=True).start()
        elif free < LOW_DISK_BYTES:
            self.disk_warning = f"Only {free / 1024**3:.1f} GB of disk space is left on the drive with the recordings."
        else:
            self.disk_warning = ""

    def _stop_locked(self) -> dict:
        self.running = False
        result = {"meetingId": self.meeting_id, "tracks": {}}
        backend = self._backend()
        now = backend.clock()
        for track in self.tracks.values():
            if track.source is not None:
                try:
                    track.drain(now + 2.0 * self._speed(), self.t0, 2.0 * self._speed())
                except Exception:
                    pass
                track.source.stop()
            track.close()
        duration = max([t.written for t in self.tracks.values()] or [0]) / TARGET_RATE
        if self.mode == "recording" and self.folder is not None:
            # Both files get the same length, so a position means the same
            # moment in each of them.
            longest = max([t.written for t in self.tracks.values()] or [0])
            for track in self.tracks.values():
                recorded = track.resampler is not None
                result["tracks"][track.name] = {
                    "recorded": recorded,
                    "device": track.device,
                    "gaps": track.gaps,
                    "off": track.state == "off",
                    "heard": track.heard_at is not None,
                    "error": track.open_error,
                }
                if not recorded and track.path is not None:
                    track.path.unlink(missing_ok=True)
            result.update(merge_parts(self.folder, self.offset_s, longest))
            result["startedAt"] = self.started_wall
            result["stopReason"] = self.stop_reason
            log("recording stopped", self.meeting_id, f"{result.get('durationMs', 0) / 1000:.1f} s")
        else:
            result["durationMs"] = int(duration * 1000)
        self.mode = "idle"
        self.tracks = {}
        self.meeting_id = ""
        return result

    def stop(self) -> dict:
        thread = self.thread
        with self.lock:
            if self.mode == "idle":
                return {"meetingId": "", "tracks": {}}
            result = self._stop_locked()
        if thread and thread is not threading.current_thread():
            thread.join(timeout=3)
        return result

    # --- status ---

    def status(self) -> dict:
        with self.lock:
            if self.mode == "idle":
                return {"mode": "idle", "stopReason": self.stop_reason}
            now = self._backend().clock()
            elapsed = now - self.t0
            tracks = {}
            warnings = []
            for name, track in self.tracks.items():
                tracks[name] = {
                    "state": track.state,
                    "device": track.device,
                    "level": round(track.level, 4),
                    "levelDb": round(db(track.level), 1),
                    "heard": track.heard_at is not None,
                    "gaps": track.gaps,
                    "followed": track.followed,
                    # The newest levels (0..255) and how many there are in all,
                    # so that a reader sees which of them are new to it.
                    "recent": [v >> 7 for v in track.peaks[-RECENT_PEAKS:]],
                    "peaks": len(track.peaks),
                }
                label = "microphone" if name == "mic" else "computer sound"
                if track.state == "absent":
                    warnings.append(
                        {
                            "code": f"{name}-absent",
                            "text": f"The {label} is NOT being recorded: {track.open_error or 'no device was found'}.",
                        }
                    )
                elif track.state == "lost":
                    warnings.append(
                        {
                            "code": f"{name}-lost",
                            "text": f"The {label} device ({track.device}) disappeared. That track is silent until it comes back.",
                        }
                    )
                elif track.state == "failed":
                    warnings.append(
                        {
                            "code": f"{name}-failed",
                            "text": f"The {label} is NO LONGER being recorded: it could not be written to disk ({track.open_error}).",
                        }
                    )
                elif track.state == "silent" and track.heard_at is None:
                    warnings.append(
                        {
                            "code": f"{name}-silent",
                            "text": f"No sound has come from the {label} ({track.device}) since the recording started.",
                        }
                    )
                elif track.state == "silent":
                    minutes = max(1, int((now - max(track.heard_at, track.attached_at)) // 60))
                    warnings.append(
                        {
                            "code": f"{name}-quiet",
                            "text": f"No sound has come from the {label} ({track.device}) for {minutes} "
                            f"minute{'' if minutes == 1 else 's'}."
                            + (
                                " nottee keeps to the device chosen in Settings. If you changed the "
                                "loudspeaker or headset in Windows during the meeting, stop the recording, "
                                "choose the Windows default in Settings and start again."
                                if self.wanted.get(name)
                                else ""
                            ),
                        }
                    )
            notes = [
                {
                    "code": f"{name}-moved",
                    "text": f"The {'microphone' if name == 'mic' else 'computer sound'} moved to another device during "
                    f"this recording ({track.device}). nottee followed it.",
                }
                for name, track in self.tracks.items()
                if track.followed
            ]
            if self.disk_warning:
                warnings.append({"code": "low-disk", "text": self.disk_warning})
            return {
                "mode": self.mode,
                "meetingId": self.meeting_id,
                "elapsedS": round(elapsed + self.offset_s, 1),
                "tracks": tracks,
                "warnings": warnings,
                "notes": notes,
            }


def merge_parts(folder: Path, last_offset_s: float | None = None, last_frames: int | None = None) -> dict:
    """Finish the files of a recording: join the part files of each track
    into <track>.flac. A meeting that was left and joined again has several
    parts; they are joined with silence for the time in between, so positions
    in the file still match the wall clock.

    Nothing is taken away before its replacement is safely on disk. The
    joined file is written under a temporary name, checked, and only then
    takes the place of the old file; only after that are the parts removed.
    A part that holds audio but cannot be read stops the join of that track:
    its parts stay where they are and the track is listed under "errors".

    `last_frames` is the length the newest part should have (both tracks get
    the same length). Without it (recovery after a crash) the parts are taken
    as long as they are."""
    # One join at a time: two requests for the same folder would read and
    # replace the same files.
    with MERGE_LOCK:
        return _merge_parts(folder, last_offset_s, last_frames)


def _merge_parts(folder: Path, last_offset_s: float | None, last_frames: int | None) -> dict:
    import soundfile as sf

    meta = read_json(folder / "recording.json", {}) or {}
    known = {int(p["part"]): float(p.get("offsetS") or 0.0) for p in (meta.get("parts") or []) if "part" in p}
    present = []
    errors = {}
    peaks_out = {}
    total_frames = 0
    for name in TRACKS:
        final = folder / f"{name}.flac"
        compressed = folder / f"{name}.opus"
        numbers = sorted(
            int(m.group(1)) for m in (PART_NAME.match(path.name) for path in folder.glob(f"{name}.part*.flac")) if m
        )
        parts = [(number, folder / f"{name}.part{number}.flac") for number in numbers]
        earlier_file = final if final.is_file() else compressed if compressed.is_file() else None
        if not parts and earlier_file is None:
            continue
        tmp = folder / f"{name}.joining.flac"
        want = None if last_frames is None else int((last_offset_s or 0.0) * TARGET_RATE) + last_frames
        sources = ([(None, earlier_file)] if earlier_file is not None else []) + parts
        try:
            try:
                frames, peaks = _join(sources, known, want, tmp, final, read_blocks)
            except Exception as error:
                # Usually a part that was never closed. Read each file whole,
                # with everything that can be done for a damaged one.
                tmp.unlink(missing_ok=True)
                log(f"{name}: joining the careful way ({type(error).__name__}: {error})")
                frames, peaks = _join(sources, known, want, tmp, final, lambda path: [_read_audio(path)])
            for _, path in parts:
                path.unlink(missing_ok=True)
            # The lossless file now holds everything the compressed one did.
            compressed.unlink(missing_ok=True)
        except Exception as error:
            tmp.unlink(missing_ok=True)
            errors[name] = f"{type(error).__name__}: {error}"
            log(f"{name}: the parts could not be joined ({errors[name]}); they were left as they are")
            if earlier_file is not None:
                present.append(name)  # what was recorded before is still there
                try:
                    total_frames = max(total_frames, int(sf.info(str(earlier_file)).duration * TARGET_RATE))
                except Exception:
                    pass
            continue
        peaks_out[name] = peaks
        total_frames = max(total_frames, frames)
        present.append(name)
    if peaks_out:
        old = read_json(folder / "peaks.json", {}) or {}
        kept = {name: old[name] for name in TRACKS if name in old and name not in peaks_out}
        write_json_atomic(folder / "peaks.json", {"perSecond": PEAKS_PER_SECOND, "max": 255, **kept, **peaks_out})
    meta["recordedS"] = round(total_frames / TARGET_RATE, 3)
    if meta.get("parts"):
        write_json_atomic(folder / "recording.json", meta)
    result = {"present": present, "durationMs": int(total_frames * 1000 / TARGET_RATE), "sampleRate": TARGET_RATE}
    if errors:
        result["errors"] = errors
    return result


def _join(sources: list, known: dict, want: int | None, tmp: Path, final: Path, read) -> tuple[int, list[int]]:
    """Make `final` from the files of one track, each at its place in time,
    and answer its length and its waveform. The sources are left alone,
    except that a single file which already is the whole track only gets its
    new name: encoding it again would gain nothing."""
    if len(sources) == 1 and read is read_blocks:
        number, path = sources[0]
        if path.suffix == ".flac" and int(known.get(number, 0) * TARGET_RATE) == 0:
            frames, _, peaks = check(path)
            if frames and frames >= (want or 0):
                if path != final:
                    os.replace(path, final)
                return frames, peaks

    def blocks():
        length = 0
        for number, path in sources:
            # A part nobody noted the start of (the note is written before
            # the part is opened, so this is rare) follows what is there.
            start = int(known.get(number, length / TARGET_RATE) * TARGET_RATE)
            yield from silence(start - length)
            length = max(length, start)
            for data in read(path):
                length += len(data)
                yield data
        yield from silence((want or 0) - length)

    frames, peaks = write_flac(tmp, blocks())
    os.replace(tmp, final)
    return frames, peaks


def _read_audio(path: Path) -> np.ndarray:
    """The samples of a part or of a finished track, int16 mono at 16 kHz.
    A file that holds no audio yet (a recording stopped at once) is an empty
    part. A file that holds audio but cannot be read raises: the caller must
    not go on and replace it with silence."""
    import soundfile as sf

    try:
        data, rate = sf.read(str(path), dtype="int16", always_2d=True)
        if rate == TARGET_RATE and data.shape[1] == 1:
            return data[:, 0]
        converter = MonoResampler(rate, data.shape[1])
        return np.concatenate([converter.process(data), converter.flush()])
    except Exception as error:
        try:
            size = path.stat().st_size
        except OSError:
            size = 0
        if size < EMPTY_PART_BYTES:
            log(f"{path.name} holds no audio ({error}); treated as empty")
            return np.zeros(0, dtype=np.int16)
        # A file that was never closed (the engine was killed) often cannot
        # be opened this way. Decode what is there.
        try:
            data = _decode_damaged(path)
        except Exception as second:
            raise RuntimeError(f"{path.name} could not be read ({error}; {second})") from second
        if len(data) == 0:
            raise RuntimeError(f"{path.name} could not be read ({error})") from error
        log(f"{path.name} was not closed properly; {len(data) / TARGET_RATE:.1f} s were read from it")
        return data


def _decode_damaged(path: Path) -> np.ndarray:
    """Whatever can be decoded from a file that ends abruptly."""
    import av

    out = []
    with av.open(str(path)) as container:
        stream = container.streams.audio[0]
        converter = av.AudioResampler(format="s16", layout="mono", rate=TARGET_RATE)
        try:
            for frame in container.decode(stream):
                out.extend(f.to_ndarray().reshape(-1) for f in converter.resample(frame))
        except Exception as error:
            log(f"{path.name}: decoding stopped early ({type(error).__name__}: {error})")
    return np.concatenate(out).astype(np.int16) if out else np.zeros(0, dtype=np.int16)


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".000Z"


def _parse_time(text: str) -> float | None:
    import calendar

    try:
        return calendar.timegm(time.strptime(text[:19], "%Y-%m-%dT%H:%M:%S"))
    except (ValueError, TypeError):
        return None
