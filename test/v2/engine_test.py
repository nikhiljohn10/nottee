"""Unit tests of the engine: recorder, echo removal, voiceprint library, and
the pieces of the pipeline that need no model.

Run through `npm test` (test/engine.test.js), or by hand from the repo root:
    engine\\.venv\\Scripts\\python.exe -m unittest test.v2.engine_test -v

No audio device, GPU or model file is used: recordings come from WAV files
played as fake devices, 20 times faster than real time.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "engine"))
os.environ["NOTTEE_ENGINE_STUB"] = "1"
os.environ["NOTTEE_FAKE_SPEED"] = "20"

import preflight  # noqa: E402

from nottee_engine import api, clean, echo, importer, overlap, pipeline, splitter  # noqa: E402
from nottee_engine import recorder as recorder_module  # noqa: E402
from nottee_engine import second as second_pass  # noqa: E402
from nottee_engine.audio_io import Source, compress_track, read_mono16k  # noqa: E402
from nottee_engine.common import TARGET_RATE  # noqa: E402
from nottee_engine.people import AUTO_START, People  # noqa: E402
from nottee_engine.recorder import Recorder, merge_parts  # noqa: E402
from nottee_engine.transcriber import Transcriber, respell  # noqa: E402

RATE = 16000


def tone_bursts(seconds: float, rate: int, seed: int, level: float = 0.3) -> np.ndarray:
    """Noise that switches on and off like speech does."""
    rng = np.random.default_rng(seed)
    gate = np.repeat(rng.random(int(seconds * 4) + 1) > 0.45, rate // 4)[: int(seconds * rate)]
    return (rng.standard_normal(len(gate)) * level * gate).astype(np.float32)


def level(samples: np.ndarray, start_s: float, end_s: float) -> float:
    """How loud a stretch of a 16 kHz track is (root mean square)."""
    part = samples[int(start_s * RATE) : int(end_s * RATE)]
    return float(np.sqrt(np.mean(np.square(part, dtype=np.float64))))


class Devices:
    """A folder of WAV files that the engine treats as audio devices."""

    def __init__(self):
        self.folder = Path(tempfile.mkdtemp(prefix="nottee-dev-"))
        os.environ["NOTTEE_FAKE_AUDIO"] = str(self.folder)

    def write(self, kind: str, data: np.ndarray, rate: int = RATE, channels: int = 1):
        if channels == 2:
            data = np.stack([data, data], axis=1)
        sf.write(str(self.folder / f"{kind}.wav"), data, rate, subtype="PCM_16")

    def close(self):
        shutil.rmtree(self.folder, ignore_errors=True)


def record(recorder: Recorder, folder: Path, seconds: float, mic: str = "", system: str = "") -> tuple[dict, dict]:
    """Record until the (fake) clock shows `seconds`. Returns (last status, result)."""
    recorder.start("m1", folder, mic=mic, system=system)
    deadline = time.time() + 30
    status = recorder.status()
    while status["elapsedS"] < seconds and time.time() < deadline:
        time.sleep(0.02)
        status = recorder.status()
    return status, recorder.stop()


class RecorderTests(unittest.TestCase):
    def setUp(self):
        self.devices = Devices()
        self.out = Path(tempfile.mkdtemp(prefix="nottee-rec-"))

    def tearDown(self):
        self.devices.close()
        shutil.rmtree(self.out, ignore_errors=True)

    def test_two_tracks_same_length_and_in_sync(self):
        clicks = np.zeros(RATE * 20, dtype=np.float32)
        for second in (1.0, 4.5, 9.25, 13.0, 18.5):
            clicks[int(second * RATE) : int(second * RATE) + 400] = 0.8
        self.devices.write("mic", clicks)
        # The loopback device of a PC is 48 kHz stereo.
        up = np.interp(np.arange(0, len(clicks), RATE / 48000), np.arange(len(clicks)), clicks).astype(np.float32)
        self.devices.write("system", up, 48000, 2)
        status, result = record(Recorder(), self.out, 21)
        self.assertEqual(status["warnings"], [])
        self.assertEqual(sorted(result["present"]), ["mic", "system"])
        mic, system = read_mono16k(self.out / "mic.flac"), read_mono16k(self.out / "system.flac")
        self.assertEqual(len(mic), len(system))
        self.assertGreaterEqual(len(mic) / RATE, 20)
        # The same clicks must sit at the same place in both files.
        first_mic = int(np.argmax(np.abs(mic) > 0.2))
        first_system = int(np.argmax(np.abs(system) > 0.2))
        self.assertLess(abs(first_mic - first_system) / RATE, 0.02, "tracks are more than 20 ms apart")
        for name in ("mic", "system"):
            self.assertFalse((self.out / f"{name}.part1.flac").exists())
        peaks = pipeline.read_json(self.out / "peaks.json")
        self.assertEqual(peaks["perSecond"], 25)
        self.assertEqual(len(peaks["mic"]), len(peaks["system"]))
        self.assertGreater(max(peaks["system"]), 100)

    def test_a_silent_source_is_reported_after_a_minute(self):
        self.devices.write("mic", tone_bursts(70, RATE, 1))
        self.devices.write("system", np.zeros(RATE * 70, dtype=np.float32))
        recorder = Recorder()
        recorder.start("m1", self.out)
        early = None
        deadline = time.time() + 30
        while time.time() < deadline:
            status = recorder.status()
            if early is None and status["elapsedS"] >= 30:
                early = status
            if status["elapsedS"] >= 63:
                break
            time.sleep(0.02)
        recorder.stop()
        self.assertIsNotNone(early)
        self.assertEqual(early["warnings"], [], "no warning before the first minute is over")
        codes = [w["code"] for w in status["warnings"]]
        self.assertEqual(codes, ["system-silent"])
        self.assertEqual(status["tracks"]["system"]["state"], "silent")
        self.assertEqual(status["tracks"]["mic"]["state"], "ok")

    def test_computer_sound_that_stops_for_a_long_time_is_reported(self):
        # The device that was opened delivers nothing any more. (The limit
        # is 5 minutes; 10 seconds here.)
        self.devices.write("mic", tone_bursts(4, RATE, 17))  # the microphone is quiet for as long
        self.devices.write("system", tone_bursts(4, RATE, 18))
        limit = recorder_module.QUIET_AFTER_S
        recorder_module.QUIET_AFTER_S = 10.0
        try:
            recorder = Recorder()
            recorder.start("m1", self.out, mic="none")
            early = None
            deadline = time.time() + 30
            while time.time() < deadline:
                status = recorder.status()
                if early is None and status["elapsedS"] >= 8:
                    early = status
                if status["elapsedS"] >= 16:
                    break
                time.sleep(0.02)
            recorder.stop()
        finally:
            recorder_module.QUIET_AFTER_S = limit
        self.assertEqual(early["warnings"], [], "no warning before the limit")
        self.assertEqual([w["code"] for w in status["warnings"]], ["system-quiet"])
        self.assertNotIn(
            "headset", status["warnings"][0]["text"], "the default device is followed, so that is not the reason"
        )
        self.assertEqual(status["tracks"]["system"]["state"], "silent")
        self.assertTrue(status["tracks"]["system"]["heard"])

    def change_default_at(self, seconds: float, until: float, system: str = "") -> dict:
        """Record; at `seconds` the default output becomes headset.wav."""
        recorder = Recorder()
        recorder.start("m1", self.out, system=system)
        changed = False
        deadline = time.time() + 30
        while time.time() < deadline:
            status = recorder.status()
            if not changed and status["elapsedS"] >= seconds:
                (self.devices.folder / "system.default").write_text("headset", encoding="utf-8")
                changed = True
            if status["elapsedS"] >= until:
                break
            time.sleep(0.02)
        recorder.stop()
        return status

    def test_a_changed_default_output_device_is_followed(self):
        # A headset is plugged in after 4 seconds: Windows makes it the
        # default, and the loudspeakers that were being recorded go quiet.
        rng = np.random.default_rng(5)
        self.devices.write("mic", (rng.standard_normal(RATE * 30) * 0.1).astype(np.float32))
        self.devices.write("system", (rng.standard_normal(RATE * 30) * 0.2).astype(np.float32))
        self.devices.write("headset", (rng.standard_normal(48000 * 30) * 0.02).astype(np.float32), 48000, 2)
        status = self.change_default_at(4, 14)
        self.assertEqual(status["warnings"], [])
        self.assertEqual([n["code"] for n in status["notes"]], ["system-moved"])
        self.assertEqual(status["tracks"]["system"]["followed"], 1)
        self.assertIn("headset.wav", status["tracks"]["system"]["device"])
        self.assertEqual(status["tracks"]["mic"]["state"], "ok")
        mic, system = read_mono16k(self.out / "mic.flac"), read_mono16k(self.out / "system.flac")
        self.assertEqual(len(mic), len(system))
        self.assertGreater(level(system, 1, 3.5), 0.15, "the loudspeakers before the change")
        after = level(system, 9, 13)  # white noise loses level when it is brought from 48 to 16 kHz
        self.assertTrue(0.005 < after < 0.05, f"the headset after the change: {after:.4f}")
        self.assertGreater(level(mic, 9, 13), 0.07, "the microphone goes on after the change")

    def test_a_microphone_that_comes_back_as_another_device_is_found(self):
        # The microphone disappears after 3 seconds. Once that is reported,
        # another one is plugged in and Windows makes it the default. (With
        # the fast clock of the tests the loss is noticed at about 15 s.)
        rng = np.random.default_rng(8)
        self.devices.write("mic", (rng.standard_normal(RATE * 3) * 0.1).astype(np.float32))
        self.devices.write("system", (rng.standard_normal(RATE * 70) * 0.2).astype(np.float32))
        self.devices.write("usbmic", (rng.standard_normal(RATE * 70) * 0.1).astype(np.float32))
        recorder = Recorder()
        recorder.start("m1", self.out)
        lost, plugged = None, False
        deadline = time.time() + 30
        while time.time() < deadline:
            status = recorder.status()
            if lost is None and status["tracks"]["mic"]["state"] == "lost":
                lost = status
            if lost and not plugged:
                (self.devices.folder / "mic.default").write_text("usbmic", encoding="utf-8")
                plugged = True
            if status["elapsedS"] >= 40:
                break
            time.sleep(0.02)
        recorder.stop()
        self.assertIsNotNone(lost, "the loss was reported first")
        self.assertEqual([w["code"] for w in lost["warnings"]], ["mic-lost"])
        self.assertEqual(status["tracks"]["mic"]["state"], "ok")
        self.assertIn("usbmic.wav", status["tracks"]["mic"]["device"])
        self.assertEqual(status["warnings"], [])
        self.assertEqual(status["tracks"]["system"]["followed"], 0)
        mic, system = read_mono16k(self.out / "mic.flac"), read_mono16k(self.out / "system.flac")
        self.assertEqual(len(mic), len(system))
        self.assertLess(level(mic, 5, 10), 0.001, "silence while there was no microphone")
        self.assertGreater(level(mic, 33, 38), 0.07, "the new microphone is recorded")
        self.assertGreater(level(system, 33, 38), 0.15, "the computer's sound goes on")

    def test_an_output_device_chosen_by_name_is_kept(self):
        rng = np.random.default_rng(6)
        self.devices.write("mic", (rng.standard_normal(RATE * 30) * 0.1).astype(np.float32))
        self.devices.write("system", (rng.standard_normal(RATE * 30) * 0.2).astype(np.float32))
        self.devices.write("headset", (rng.standard_normal(RATE * 30) * 0.02).astype(np.float32))
        status = self.change_default_at(2, 9, system="Fake system (system.wav)")
        self.assertEqual(status["tracks"]["system"]["followed"], 0)
        self.assertEqual(status["notes"], [])
        self.assertIn("system.wav", status["tracks"]["system"]["device"])

    def test_a_quiet_microphone_is_not_reported_after_it_was_heard(self):
        self.devices.write("mic", np.concatenate([tone_bursts(4, RATE, 19), np.zeros(RATE * 20, dtype=np.float32)]))
        self.devices.write("system", tone_bursts(24, RATE, 20))
        limit = recorder_module.QUIET_AFTER_S
        recorder_module.QUIET_AFTER_S = 10.0
        try:
            status, _ = record(Recorder(), self.out, 18)
        finally:
            recorder_module.QUIET_AFTER_S = limit
        self.assertEqual(status["warnings"], [], "the owner listening is not a fault")

    @staticmethod
    def feed_track(arrivals):
        """A track fed by hand: `arrivals` is a list of clock times, one per
        chunk of 20 ms. Returns the track after all of them were placed."""
        track = recorder_module.Track("mic", None, 1)
        source = Source("mic", "by hand", RATE, 1)
        track.attach(source, 0.0, 0.0)
        chunk = np.full(RATE // 50, 8000, dtype=np.int16).tobytes()
        pending = list(arrivals)
        now = 0.0
        while pending or now < arrivals[-1] + 1.0:
            now += 0.1
            while pending and pending[0] <= now:
                source.chunks.append((pending.pop(0), chunk))
            track.drain(now, 0.0)
        track.close()
        return track

    def test_chunks_that_arrive_late_and_then_catch_up_do_not_move_the_track(self):
        # The program stalls for 150 ms after one second: the chunks of that
        # time wait in the device and all arrive when the stall ends.
        arrivals = [(i + 1) * 0.02 for i in range(150)]
        stall_end = 1.02 + 0.15
        arrivals = [max(t, stall_end) if 1.0 < t <= stall_end else t for t in arrivals]
        track = self.feed_track(arrivals)
        self.assertEqual(track.gaps, 0, "silence was put in although no sound was missing")
        self.assertEqual(track.written, 150 * RATE // 50)
        self.assertEqual(min(track.peaks), 8000)

    def test_sound_that_is_really_missing_becomes_silence_of_the_same_length(self):
        # A loopback device: nothing plays for half a second, then it goes on.
        arrivals = [(i + 1) * 0.02 for i in range(50)] + [1.5 + (i + 1) * 0.02 for i in range(100)]
        track = self.feed_track(arrivals)
        self.assertEqual(track.gaps, 1)
        self.assertEqual(track.written, 150 * RATE // 50 + RATE // 2)
        silent = [i for i, peak in enumerate(track.peaks) if peak == 0]
        self.assertEqual(silent, list(range(25, 25 + len(silent))), "the silence sits where the sound was missing")
        self.assertIn(len(silent), (12, 13))  # 0.5 s at 25 peaks per second

    def test_no_chunk_is_lost_between_the_device_and_the_recorder(self):
        source = Source("mic", "test", RATE, 1)
        count = 200000

        def deliver():
            for number in range(count):
                source.chunks.append((float(number), b""))

        thread = threading.Thread(target=deliver)
        thread.start()
        got = []
        while thread.is_alive():
            got += source.take()
        thread.join()
        got += source.take()
        self.assertEqual([int(at) for at, _ in got], list(range(count)), "every chunk arrives once, in order")

    def test_a_microphone_that_disappears_is_reported_and_the_track_stays_aligned(self):
        self.devices.write("mic", tone_bursts(4, RATE, 2))  # the fake microphone stops after 4 s
        self.devices.write("system", tone_bursts(45, RATE, 3))
        status, result = record(Recorder(), self.out, 40)
        self.assertIn("mic-lost", [w["code"] for w in status["warnings"]])
        self.assertEqual(status["tracks"]["mic"]["state"], "lost")
        mic, system = read_mono16k(self.out / "mic.flac"), read_mono16k(self.out / "system.flac")
        self.assertEqual(len(mic), len(system))
        self.assertGreater(float(np.abs(mic[: 3 * RATE]).max()), 0.05)
        self.assertEqual(
            float(np.abs(mic[8 * RATE :]).max()), 0.0, "after the loss the track is silence, not stale sound"
        )

    def test_a_missing_source_is_reported_and_nothing_is_written_for_it(self):
        self.devices.write("system", tone_bursts(8, RATE, 4))
        status, result = record(Recorder(), self.out, 6)
        self.assertIn("mic-absent", [w["code"] for w in status["warnings"]])
        self.assertIn("NOT being recorded", status["warnings"][0]["text"])
        self.assertEqual(result["present"], ["system"])
        self.assertFalse(result["tracks"]["mic"]["recorded"])
        self.assertFalse((self.out / "mic.flac").exists())

    def test_a_source_switched_off_on_purpose_is_not_a_warning(self):
        self.devices.write("mic", tone_bursts(8, RATE, 5))
        self.devices.write("system", tone_bursts(8, RATE, 6))
        status, result = record(Recorder(), self.out, 6, mic="none")
        self.assertEqual(status["warnings"], [])
        self.assertEqual(status["tracks"]["mic"]["state"], "off")
        self.assertTrue(result["tracks"]["mic"]["off"])
        self.assertEqual(result["present"], ["system"])

    def test_joining_again_continues_the_same_recording(self):
        self.devices.write("mic", tone_bursts(30, RATE, 7))
        self.devices.write("system", tone_bursts(30, RATE, 8))
        recorder = Recorder()
        _, first = record(recorder, self.out, 6)
        self.assertGreater(float(np.abs(read_mono16k(self.out / "system.flac")).max()), 0.05)
        first_s = first["durationMs"] / 1000
        # Pretend the meeting started long enough ago that three seconds have
        # passed since the first part ended (the fake devices run faster than
        # the wall clock, which is what the gap is measured with).
        meta = pipeline.read_json(self.out / "recording.json")
        meta["startedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(time.time() - first_s - 3)) + ".000Z"
        pipeline.write_json_atomic(self.out / "recording.json", meta)
        _, second = record(recorder, self.out, first_s + 3 + 5)  # the clock shown continues from the first part
        total = second["durationMs"] / 1000
        self.assertGreater(total, first_s + 2 + 4.5, "the time away is part of the recording")
        system = read_mono16k(self.out / "system.flac")
        gap = system[int((first_s + 0.3) * RATE) : int((first_s + 1.8) * RATE)]
        self.assertEqual(float(np.abs(gap).max()), 0.0, "the time away is silence")
        self.assertGreater(float(np.abs(system[int((total - 3) * RATE) :]).max()), 0.05)
        self.assertEqual(len(pipeline.read_json(self.out / "recording.json")["parts"]), 2)

    def _parts(self, seconds=(4, 3), offsets=(0.0, 6.0)):
        """Part files as a recording leaves them when it is never closed."""
        self.out.mkdir(parents=True, exist_ok=True)
        tones = []
        for number, length in enumerate(seconds, start=1):
            tone = (tone_bursts(length, RATE, 40 + number) * 32767).astype(np.int16)
            tones.append(tone)
            for track in ("mic", "system"):
                sf.write(str(self.out / f"{track}.part{number}.flac"), tone, RATE, format="FLAC", subtype="PCM_16")
        pipeline.write_json_atomic(
            self.out / "recording.json",
            {
                "startedAt": "2026-03-02T09:00:00.000Z",
                "parts": [{"part": n, "offsetS": o} for n, o in enumerate(offsets, start=1)],
            },
        )
        return tones

    def test_parts_left_by_a_crash_are_joined_each_at_its_place(self):
        tones = self._parts()
        # A third part nobody noted the start of, and more than nine parts
        # sort wrongly as text: neither may confuse the join.
        sf.write(str(self.out / "system.part10.flac"), tones[0][:RATE], RATE, format="FLAC", subtype="PCM_16")
        result = merge_parts(self.out)
        self.assertEqual(sorted(result["present"]), ["mic", "system"])
        self.assertNotIn("errors", result)
        mic, _ = sf.read(str(self.out / "mic.flac"), dtype="int16")
        self.assertEqual(len(mic), 9 * RATE)
        np.testing.assert_array_equal(mic[: 4 * RATE], tones[0])
        self.assertEqual(int(np.abs(mic[4 * RATE : 6 * RATE]).max()), 0, "the time between the parts is silence")
        np.testing.assert_array_equal(mic[6 * RATE :], tones[1])
        system, _ = sf.read(str(self.out / "system.flac"), dtype="int16")
        self.assertEqual(len(system), 10 * RATE, "the part without a noted start follows what is there")
        self.assertEqual(list(self.out.glob("*.part*.flac")), [])
        self.assertTrue((self.out / "peaks.json").is_file())

    def test_a_part_that_cannot_be_read_stops_the_join_and_nothing_is_removed(self):
        tones = self._parts()
        earlier = (tone_bursts(2, RATE, 60) * 32767).astype(np.int16)
        sf.write(str(self.out / "mic.flac"), earlier, RATE, format="FLAC", subtype="PCM_16")
        # Bytes that are no audio at all, far too many to be an empty part.
        (self.out / "mic.part2.flac").write_bytes(os.urandom(200000))
        result = merge_parts(self.out)
        self.assertIn("mic", result["errors"])
        self.assertIn("mic", result["present"], "what was recorded earlier is still there")
        kept, _ = sf.read(str(self.out / "mic.flac"), dtype="int16")
        np.testing.assert_array_equal(kept, earlier)
        self.assertTrue((self.out / "mic.part1.flac").is_file())
        self.assertTrue((self.out / "mic.part2.flac").is_file())
        self.assertFalse((self.out / "mic.joining.flac").exists())
        # The other track is not held back by it.
        self.assertNotIn("system", result["errors"])
        self.assertEqual(len(sf.read(str(self.out / "system.flac"), dtype="int16")[0]), 9 * RATE)
        self.assertEqual(len(tones), 2)

    def test_a_join_that_cannot_be_written_keeps_every_part(self):
        self._parts()
        original = sf.SoundFile

        def failing(file, *args, **kwargs):
            if str(file).endswith("mic.joining.flac"):
                raise OSError(28, "No space left on device")
            return original(file, *args, **kwargs)

        sf.SoundFile = failing
        try:
            result = merge_parts(self.out)
        finally:
            sf.SoundFile = original
        self.assertIn("mic", result["errors"])
        self.assertNotIn("mic", result["present"])
        self.assertTrue((self.out / "mic.part1.flac").is_file())
        self.assertTrue((self.out / "mic.part2.flac").is_file())
        self.assertFalse((self.out / "mic.flac").exists())
        # Tried again when there is room, it works.
        again = merge_parts(self.out)
        self.assertNotIn("errors", again)
        self.assertEqual(len(sf.read(str(self.out / "mic.flac"), dtype="int16")[0]), 9 * RATE)

    def test_a_file_that_was_never_closed_is_read_as_far_as_it_goes(self):
        tone = (tone_bursts(20, RATE, 70) * 32767).astype(np.int16)
        self.out.mkdir(parents=True, exist_ok=True)
        whole = self.out / "whole.flac"
        sf.write(str(whole), tone, RATE, format="FLAC", subtype="PCM_16")
        data = whole.read_bytes()
        (self.out / "system.part1.flac").write_bytes(data[: int(len(data) * 0.6)])
        whole.unlink()
        result = merge_parts(self.out)
        self.assertEqual(result["present"], ["system"])
        got, _ = sf.read(str(self.out / "system.flac"), dtype="int16")
        self.assertGreater(len(got), 8 * RATE, "most of what was written is recovered")
        self.assertLess(len(got), 20 * RATE)
        np.testing.assert_array_equal(got[: 5 * RATE], tone[: 5 * RATE])

    def test_a_single_part_is_not_encoded_again(self):
        self._parts(seconds=(4,), offsets=(0.0,))
        before = (self.out / "mic.part1.flac").read_bytes()
        result = merge_parts(self.out, 0.0, 4 * RATE)
        self.assertEqual(result["durationMs"], 4000)
        self.assertEqual((self.out / "mic.flac").read_bytes(), before)
        self.assertEqual(list(self.out.glob("*.part*")), [])
        self.assertEqual(len(json.loads((self.out / "peaks.json").read_text())["mic"]), 100)

    def _split(self, parts):
        return splitter.split(
            {"dir": str(self.out), "parts": [{"dir": str(self.out / f"p{i}"), **p} for i, p in enumerate(parts)]}
        )

    def test_a_recording_is_split_without_loss(self):
        self._parts()
        merge_parts(self.out)
        whole, _ = sf.read(str(self.out / "mic.flac"), dtype="int16")
        samples = {
            0: [{"start": 0.5, "end": 1.5, "embedding": np.ones(4, dtype=np.float32)}],
            1: [
                {"start": 1.0, "end": 2.0, "embedding": np.full(4, 2, dtype=np.float32)},
                {"start": 6.5, "end": 8.0, "embedding": np.full(4, 3, dtype=np.float32)},
            ],
        }
        pipeline.save_clusters(self.out, samples)
        files = {p.name: p.read_bytes() for p in self.out.iterdir()}
        # The last part asks for more than the shorter track holds.
        answer = self._split([{"start": 0.0, "end": 5.02}, {"start": 5.02, "end": 9.5}])
        self.assertEqual({p.name: p.read_bytes() for p in self.out.iterdir() if p.is_file()}, files, "nothing changed")
        first, _ = sf.read(str(self.out / "p0" / "mic.flac"), dtype="int16")
        second, _ = sf.read(str(self.out / "p1" / "mic.flac"), dtype="int16")
        np.testing.assert_array_equal(np.concatenate([first, second])[: len(whole)], whole)
        self.assertEqual(len(second), round(4.48 * RATE))
        self.assertEqual([p["samples"] for p in answer["parts"]], [{"0": 1, "1": 1}, {"1": 1}])
        voices, refs = pipeline.load_cluster(self.out / "p1", 1)
        np.testing.assert_array_equal(voices, np.full((1, 4), 3, dtype=np.float32))
        self.assertEqual(refs, [{"start": 1.48, "end": 2.98}])
        note = json.loads((self.out / "p1" / "recording.json").read_text())
        self.assertEqual([p["offsetS"] for p in note["parts"]], [0.0, 0.98], "when the call was joined again")

    def test_a_compressed_recording_is_split_by_copying_its_packets(self):
        import av

        self.out.mkdir(parents=True, exist_ok=True)
        tone = (tone_bursts(12, RATE, 90, 0.1) * 32767).astype(np.int16)
        sf.write(str(self.out / "system.flac"), tone, RATE, format="FLAC", subtype="PCM_16")
        compress_track(self.out, "system")
        whole, _ = sf.read(str(self.out / "system.opus"), dtype="int16")
        answer = self._split([{"start": 0.0, "end": 5.0}, {"start": 5.0, "end": 12.0}])
        self.assertEqual([p["tracks"] for p in answer["parts"]], [{"system": "system.opus"}] * 2)

        def packets(path):
            with av.open(str(path)) as file:
                return [bytes(p) for p in file.demux(file.streams.audio[0]) if p.size]

        original = packets(self.out / "system.opus")
        for i, (start, end) in enumerate(((0, 5), (5, 12))):
            path = self.out / f"p{i}" / "system.opus"
            got, _ = sf.read(str(path), dtype="int16")
            self.assertEqual(len(got), (end - start) * RATE)
            copied = packets(path)
            at = start * 50 - (10 if start else 0)
            self.assertEqual(copied, original[at : at + len(copied)])
            # The decoder needs a moment to catch up, then it says the same.
            same = np.abs(got[RATE // 10 :].astype(int) - whole[start * RATE : end * RATE][RATE // 10 :])
            self.assertLess(int(same.max()), 200)

    def test_joining_again_after_compression_keeps_the_first_part(self):
        tone = (tone_bursts(6, RATE, 80, 0.1) * 32767).astype(np.int16)
        self.out.mkdir(parents=True, exist_ok=True)
        sf.write(str(self.out / "system.flac"), tone, RATE, format="FLAC", subtype="PCM_16")
        compress_track(self.out, "system")
        self.assertFalse((self.out / "system.flac").exists())
        second = (tone_bursts(3, RATE, 81, 0.1) * 32767).astype(np.int16)
        sf.write(str(self.out / "system.part2.flac"), second, RATE, format="FLAC", subtype="PCM_16")
        pipeline.write_json_atomic(
            self.out / "recording.json",
            {
                "startedAt": "2026-03-02T09:00:00.000Z",
                "parts": [{"part": 1, "offsetS": 0.0}, {"part": 2, "offsetS": 8.0}],
            },
        )
        result = merge_parts(self.out)
        self.assertNotIn("errors", result)
        joined, _ = sf.read(str(self.out / "system.flac"), dtype="int16")
        self.assertEqual(len(joined), 11 * RATE)
        self.assertGreater(float(np.abs(joined[: 6 * RATE]).max()), 1000, "the first part is still there")
        np.testing.assert_array_equal(joined[8 * RATE :], second)
        self.assertFalse((self.out / "system.opus").exists(), "one file per track is left")

    def test_a_recording_that_cannot_start_leaves_the_recorder_free(self):
        self.devices.write("mic", tone_bursts(10, RATE, 13))
        self.devices.write("system", tone_bursts(10, RATE, 14))
        recorder = Recorder()
        blocked = self.out / "blocked"
        blocked.parent.mkdir(parents=True, exist_ok=True)
        blocked.write_text("a file where the meeting's folder should be")
        with self.assertRaises(OSError):
            recorder.start("m1", blocked)
        self.assertEqual(recorder.status()["mode"], "idle")
        # The next meeting is recorded as usual.
        _, result = record(recorder, self.out / "next", 3)
        self.assertEqual(sorted(result["present"]), ["mic", "system"])

    def test_a_track_that_cannot_be_written_is_reported_and_the_other_goes_on(self):
        self.devices.write("mic", tone_bursts(30, RATE, 15))
        self.devices.write("system", tone_bursts(30, RATE, 16))
        recorder = Recorder()
        recorder.start("m1", self.out)
        deadline = time.time() + 20
        while recorder.status()["elapsedS"] < 2 and time.time() < deadline:
            time.sleep(0.02)

        class Broken:
            def write(self, data):
                raise OSError(28, "No space left on device")

            def close(self):
                pass

        with recorder.lock:
            recorder.tracks["mic"].file.close()
            recorder.tracks["mic"].file = Broken()
        codes = []
        while "mic-failed" not in codes and time.time() < deadline:
            time.sleep(0.05)
            codes = [w["code"] for w in recorder.status()["warnings"]]
        self.assertIn("mic-failed", codes)
        before = recorder.status()["elapsedS"]
        time.sleep(0.3)
        self.assertGreater(recorder.status()["elapsedS"], before, "the recording carries on")
        self.assertTrue(recorder.thread.is_alive())
        result = recorder.stop()
        self.assertIn("system", result["present"])
        self.assertGreater(float(np.abs(read_mono16k(self.out / "system.flac")).max()), 0.05)

    def test_only_one_recording_at_a_time_and_monitoring_writes_nothing(self):
        self.devices.write("mic", tone_bursts(20, RATE, 9))
        self.devices.write("system", tone_bursts(20, RATE, 10))
        recorder = Recorder()
        status = recorder.start("", None, monitor=True)
        self.assertEqual(status["mode"], "monitor")
        loudest = -120.0
        deadline = time.time() + 5  # generous: the PC may be busy
        while loudest <= -60 and time.time() < deadline:
            time.sleep(0.05)
            loudest = max(loudest, recorder.status()["tracks"]["mic"]["levelDb"])
        self.assertGreater(loudest, -60)
        recorder.start("m1", self.out)  # a real recording takes over from the meters
        with self.assertRaises(RuntimeError):
            recorder.start("m2", self.out / "other")
        recorder.stop()
        self.assertEqual(recorder.status()["mode"], "idle")
        self.assertFalse((self.out / "other").exists())

    def test_compression_keeps_the_length_and_removes_the_lossless_file(self):
        self.devices.write("mic", tone_bursts(10, RATE, 11, 0.1))
        self.devices.write("system", tone_bursts(10, RATE, 12, 0.1))
        record(Recorder(), self.out, 9)
        before = sf.info(str(self.out / "system.flac"))
        answer = compress_track(self.out, "system")
        self.assertFalse((self.out / "system.flac").exists())
        after = sf.info(str(self.out / "system.opus"))
        self.assertLess(abs(after.frames / after.samplerate - before.frames / before.samplerate), 0.2)
        self.assertLess(answer["after"], answer["before"])
        self.assertEqual(len(read_mono16k(self.out / "system.opus")) // RATE, before.frames // RATE)


class ClipTests(unittest.TestCase):
    """A piece of a recording as a file of its own."""

    def test_spans_are_joined_in_order_and_faded_only_at_the_join(self):
        from nottee_engine.clip import FADE, join

        audio = np.ones(16000 * 4, dtype=np.float32)
        out = join(audio, [{"start": 0, "end": 1}, {"start": 3, "end": 9}])
        self.assertEqual(len(out), 32000)
        self.assertEqual(out[0], 1.0)
        self.assertEqual(out[-1], 1.0)
        self.assertEqual(out[15999], 0.0)
        self.assertEqual(out[16000], 0.0)
        self.assertEqual(out[16000 + FADE], 1.0)
        self.assertEqual(float(audio.min()), 1.0, "the recording in memory is not changed")

    def test_two_loud_tracks_do_not_clip_and_the_longer_one_counts(self):
        from nottee_engine.clip import mix

        out = mix([np.full(10, 0.8, dtype=np.float32), np.full(20, 0.8, dtype=np.float32)])
        self.assertEqual(len(out), 20)
        self.assertAlmostEqual(float(out.max()), 0.98, places=5)
        self.assertAlmostEqual(float(out[15]), 0.49, places=5)


class OverlapTests(unittest.TestCase):
    """Where two people talk at once: the parts that need no model."""

    def test_runs_become_stretches_short_ones_are_left_out_and_near_ones_joined(self):
        frame = 0.02
        two = np.zeros(1000, dtype=bool)
        two[100:150] = True  # 1 second
        two[155:180] = True  # 0.1 second later: the same stretch
        two[400:405] = True  # 0.1 second long: too short
        two[990:1000] = True  # at the very end, 0.2 second: too short
        self.assertEqual(overlap.stretches(two, frame), [{"start": 2.0, "end": 3.6}])
        self.assertEqual(overlap.stretches(np.zeros(50, dtype=bool), frame), [])
        self.assertEqual(overlap.stretches(np.ones(50, dtype=bool), frame), [{"start": 0.0, "end": 1.0}])

    def test_every_moment_of_a_track_gets_the_answer_of_the_window_it_lies_in(self):
        # A stand-in for the model: "two voices" wherever the sound is 1.
        window, shift = 1000, 10
        audio = np.zeros(4321, dtype=np.float32)
        audio[1500:2600] = 1.0  # crosses the edges of several windows
        audio[4200:4321] = 1.0  # runs to the end of the track
        seen = []

        def run(x):
            seen.append(x.shape)
            frames = x[:, 0, :].reshape(x.shape[0], window // shift, shift).mean(axis=2)
            scores = np.zeros((x.shape[0], window // shift, 7), dtype=np.float32)
            scores[:, :, 4] = frames
            scores[:, :, 0] = 0.5
            return scores

        classes = overlap.frame_classes(audio, run, window, shift)
        self.assertEqual(len(classes), 432)
        self.assertTrue(all(shape[1:] == (1, window) for shape in seen))
        expected = audio[: 432 * shift].reshape(432, shift).mean(axis=1) > 0.5
        np.testing.assert_array_equal(classes >= overlap.FIRST_PAIR, expected)

    def test_the_stand_in_marks_the_middle_of_the_second_stretch_of_sound(self):
        rate = 16000
        audio = np.zeros(rate * 10, dtype=np.float32)
        tone = (0.3 * np.sin(np.arange(rate * 2) * 0.2)).astype(np.float32)
        audio[rate : rate * 3] = tone
        audio[rate * 5 : rate * 7] = tone
        found = overlap.two_voices(audio)
        self.assertEqual(len(found), 1)
        self.assertAlmostEqual(found[0]["start"], 5.6, delta=0.1)
        self.assertAlmostEqual(found[0]["end"], 6.4, delta=0.1)
        self.assertEqual(overlap.two_voices(audio[: rate * 4]), [])


class EchoTests(unittest.TestCase):
    def make(self, delay_s=0.07, gain=0.3):
        system = tone_bursts(40, RATE, 21)
        owner = np.zeros_like(system)
        rng = np.random.default_rng(22)
        # The owner talks from second 12 to 16 and from 30 to 33, shaped
        # differently from the system sound (low-passed noise).
        for start, end in ((12, 16), (30, 33)):
            burst = rng.standard_normal((end - start) * RATE).astype(np.float32)
            burst = np.convolve(burst, np.ones(24) / 24, mode="same") * 1.2
            owner[start * RATE : end * RATE] = burst
            system[start * RATE : end * RATE] = 0  # nobody else talks then
        room = rng.standard_normal(int(0.12 * RATE)) * np.exp(-np.arange(int(0.12 * RATE)) / (0.03 * RATE)) * 0.2
        room[0] = 1.0
        echoed = np.convolve(system, room)[: len(system)] * gain
        mic = owner.copy()
        shift = int(delay_s * RATE)
        mic[shift:] += echoed[: len(mic) - shift]
        mic += rng.standard_normal(len(mic)).astype(np.float32) * 0.001
        return mic.astype(np.float32), system, owner

    @staticmethod
    def level(x):
        return 10 * np.log10(float(np.mean(np.square(x, dtype=np.float64))) + 1e-12)

    def test_delay_is_found(self):
        mic, system, _ = self.make(delay_s=0.07)
        info = echo.delay_track(mic, system)
        self.assertTrue(info["echo"])
        self.assertLess(abs(info["delayMs"] - 70), 15)

    def test_echo_is_attenuated_and_the_owner_is_kept(self):
        mic, system, owner = self.make()
        cleaned, info = echo.remove_echo(mic, system)
        self.assertTrue(info["echo"])
        echo_only = slice(2 * RATE, 10 * RATE)
        owner_only = slice(12 * RATE + 2000, 16 * RATE - 2000)
        removed = self.level(mic[echo_only]) - self.level(cleaned[echo_only])
        self.assertGreater(removed, 12, f"echo went down by only {removed:.1f} dB")
        kept = self.level(mic[owner_only]) - self.level(cleaned[owner_only])
        self.assertLess(abs(kept), 3, f"the owner's voice changed by {kept:.1f} dB")
        self.assertGreater(echo.echo_share(info, 3, 9), 0.8)
        self.assertLess(echo.echo_share(info, 13, 15), 0.3)

    def test_headphones_leave_the_microphone_untouched(self):
        _, system, owner = self.make()
        mic = owner + np.random.default_rng(3).standard_normal(len(owner)).astype(np.float32) * 0.001
        cleaned, info = echo.remove_echo(mic, system)
        self.assertFalse(info["echo"])
        self.assertTrue(np.array_equal(cleaned, mic))
        self.assertEqual(max(info["echoShare"]), 0.0)

    def mixed(self, *words):
        """A microphone line of one-second words, and what the echo remover
        found in each: (word, share of echo)."""
        fine = (np.ones(20 * len(words)), np.repeat([share for _, share in words], 20))
        info = {"echo": True, "echoShare": [round(share, 3) for _, share in words], "fine": fine}
        line = [{"start": float(i), "end": i + 1.0, "word": f" {word}"} for i, (word, _) in enumerate(words)]
        return {"start": 0.0, "end": float(len(words)), "text": " ".join(w for w, _ in words), "words": line}, info

    def others(self, text, start=0.0):
        words = [{"start": start + i, "end": start + i + 1, "word": f" {w}"} for i, w in enumerate(text.split())]
        return [{"start": start, "end": start + len(words), "text": text, "words": words}]

    def own_lines(self, line, info, system):
        cut, count = pipeline.cut_mixed_lines([line], system, info)
        kept, _ = pipeline.drop_echo_lines(cut, system, info)
        return [seg["text"] for seg in kept], count

    def test_the_end_of_somebody_elses_sentence_is_cut_off_the_owners_line(self):
        line, info = self.mixed(
            ("to", 1), ("accounting", 1), ("yesterday", 0.9), ("please", 0), ("remember", 0), ("the", 0), ("visit", 0)
        )
        system = self.others("the invoice to accounting yesterday", -2.0)
        self.assertEqual(self.own_lines(line, info, system), (["please remember the visit"], 1))
        cut, _ = pipeline.cut_mixed_lines([line], system, info)
        self.assertEqual((cut[0]["start"], cut[0]["end"], len(cut[0]["words"])), (3.0, 7.0, 4))

    def test_the_owners_words_in_a_line_of_echo_are_kept(self):
        line, info = self.mixed(
            ("on", 0), ("Monday", 0), ("excellent", 1), ("we", 0.9), ("also", 1), ("need", 1), ("to", 1), ("order", 1)
        )
        system = self.others("excellent we also need to order", 2.0)
        self.assertEqual(self.own_lines(line, info, system), (["on Monday"], 1))

    def test_a_line_that_is_not_mixed_is_left_alone(self):
        system = self.others("the invoice to accounting yesterday")
        # A noisy value inside a sentence is no change of speaker.
        own, info = self.mixed(("please", 0), ("remember", 0.85), ("the", 0.1), ("visit", 0.5), ("today", 0))
        self.assertEqual(pipeline.cut_mixed_lines([own], system, info), ([own], 0))
        self.assertIs(pipeline.cut_mixed_lines([own], system, info)[0][0], own)
        echo_only, info = self.mixed(("to", 1), ("accounting", 0.2), ("yesterday", 1))
        self.assertEqual(self.own_lines(echo_only, info, system), ([], 0))
        # Without loudspeakers nothing is cut.
        self.assertEqual(pipeline.cut_mixed_lines([own], system, {"echo": False}), ([own], 0))

    def test_the_echo_of_every_word_is_measured(self):
        mic, system, _ = self.make()
        _, info = echo.remove_echo(mic, system)
        self.assertGreater(echo.word_share(info, 4.0, 4.4), 0.9)
        self.assertLess(echo.word_share(info, 13.0, 13.4), 0.3)
        self.assertIsNone(echo.word_share({"echo": False}, 1, 2))

    def test_echo_lines_are_dropped_from_the_transcript(self):
        info = {"echo": True, "echoShare": [0.9] * 10 + [0.1] * 10 + [0.6] * 10}
        system = [{"start": 21.0, "end": 25.0, "text": "we need to order twelve new laptops"}]
        mic = [
            {"start": 2.0, "end": 6.0, "text": "something nobody understands"},  # only echo energy
            {"start": 12.0, "end": 15.0, "text": "please remember the inspection"},  # the owner
            {"start": 21.4, "end": 25.2, "text": "We need to order 12 new laptops."},  # same words as the system line
        ]
        kept, dropped = pipeline.drop_echo_lines(mic, system, info)
        self.assertEqual(dropped, 2)
        self.assertEqual([s["text"] for s in kept], ["please remember the inspection"])
        kept, dropped = pipeline.drop_echo_lines(mic, system, {"echo": False})
        self.assertEqual((len(kept), dropped), (3, 0), "with headphones nothing is dropped")

    def test_the_owner_giving_the_same_short_answer_is_kept(self):
        info = {"echo": True, "echoShare": [0.1] * 10 + [0.7] * 10}
        system = [{"start": 2.0, "end": 3.0, "text": "Yes."}, {"start": 12.0, "end": 13.0, "text": "Yes."}]
        mic = [
            {"start": 3.2, "end": 3.8, "text": "Yes."},  # the owner, right after: hardly any echo was found there
            {"start": 12.1, "end": 13.1, "text": "Yes."},  # the loudspeaker: most of it was echo
        ]
        kept, dropped = pipeline.drop_echo_lines(mic, system, info)
        self.assertEqual(dropped, 1)
        self.assertEqual([s["start"] for s in kept], [3.2])


def unit(vector):
    vector = np.asarray(vector, dtype=np.float32)
    return vector / np.linalg.norm(vector)


def voice(axis: int, similarity: float = 1.0, other: int = 7, count: int = 3, dims: int = 16) -> np.ndarray:
    """`count` embeddings whose cosine with axis `axis` is `similarity`."""
    base = np.zeros(dims, dtype=np.float32)
    base[axis] = similarity
    base[other] = np.sqrt(max(0.0, 1 - similarity**2))
    return np.stack([unit(base)] * count)


def refs(meeting: str, cluster: int, count: int = 3):
    return [{"meeting": meeting, "cluster": cluster, "start": float(i), "end": float(i + 2)} for i in range(count)]


class PeopleTests(unittest.TestCase):
    def setUp(self):
        self.folder = Path(tempfile.mkdtemp(prefix="nottee-people-"))
        self.people = People(self.folder)

    def tearDown(self):
        shutil.rmtree(self.folder, ignore_errors=True)

    def test_matching_is_automatic_only_when_clearly_the_same_voice(self):
        alice = self.people.create("Alice")
        bob = self.people.create("Bob")
        self.people.add_samples(alice["id"], voice(0), refs("m1", 0))
        self.people.add_samples(bob["id"], voice(1), refs("m1", 1))
        same = self.people.match(voice(0, 0.9))
        self.assertEqual((same["personId"], same["decision"]), (alice["id"], "auto"))
        maybe = self.people.match(voice(0, 0.5))
        self.assertEqual((maybe["personId"], maybe["decision"]), (alice["id"], "suggest"))
        stranger = self.people.match(voice(2, 1.0, other=3))
        self.assertEqual(stranger["decision"], "none")
        # Between two known people: never automatic.
        between = self.people.match(np.stack([unit([0.72, 0.69] + [0] * 14)] * 3))
        self.assertNotEqual(between["decision"], "auto")

    def test_names_are_unique_and_a_person_can_be_renamed(self):
        a = self.people.create("  Alice   Example ")
        self.assertEqual(a["name"], "Alice Example")
        self.assertEqual(self.people.create("alice example")["id"], a["id"])
        self.assertEqual(self.people.update(a["id"], name="Alice E.")["name"], "Alice E.")
        with self.assertRaises(ValueError):
            self.people.create("   ")

    def test_a_rejection_is_remembered_and_makes_matching_stricter(self):
        alice = self.people.create("Alice")
        self.people.add_samples(alice["id"], voice(0), refs("m1", 0))
        lookalike = voice(0, 0.7, other=5)
        first = self.people.match(lookalike)
        self.assertEqual(first["decision"], "auto")
        self.people.reject(alice["id"], lookalike, score=first["score"], kind="auto")
        self.assertGreater(self.people.summary()["autoThreshold"], first["score"])
        again = self.people.match(lookalike)
        self.assertNotEqual(again["decision"], "auto")
        self.assertEqual(self.people.summary()["people"][0]["rejected"], 1)
        # The true voice is still recognised.
        self.assertEqual(self.people.match(voice(0, 0.97))["decision"], "auto")

    def test_thresholds_relax_only_after_a_run_of_confirmed_suggestions(self):
        alice = self.people.create("Alice")
        self.people.add_samples(alice["id"], voice(0), refs("m0", 0))
        start = self.people.summary()["autoThreshold"]
        self.assertEqual(start, AUTO_START)
        for i in range(7):
            self.people.add_samples(
                alice["id"], voice(0, 0.95), refs(f"m{i + 1}", 0), score=start - 0.03, kind="suggestion"
            )
        self.assertEqual(self.people.summary()["autoThreshold"], start, "seven confirmations are not enough")
        self.people.add_samples(alice["id"], voice(0, 0.95), refs("m8", 0), score=start - 0.03, kind="suggestion")
        relaxed = self.people.summary()["autoThreshold"]
        self.assertLess(relaxed, start)
        self.assertGreaterEqual(relaxed, 0.48)
        # One wrong automatic label takes it straight back up.
        self.people.reject(alice["id"], voice(3), score=relaxed + 0.01, kind="auto")
        self.assertGreater(self.people.summary()["autoThreshold"], relaxed)

    def test_per_person_threshold_and_exclusion(self):
        alice = self.people.create("Alice")
        self.people.add_samples(alice["id"], voice(0), refs("m1", 0))
        candidate = voice(0, 0.55)
        self.assertEqual(self.people.match(candidate)["decision"], "suggest")
        self.people.update(alice["id"], threshold=0.45)
        self.assertEqual(self.people.match(candidate)["decision"], "auto")
        self.assertEqual(self.people.match(candidate, exclude={alice["id"]})["decision"], "none")

    def test_relabelling_replaces_samples_and_unlabelling_removes_them(self):
        alice = self.people.create("Alice")
        self.people.add_samples(alice["id"], voice(0), refs("m1", 0))
        self.people.add_samples(alice["id"], voice(0, 0.9), refs("m1", 0))  # same speaker, same meeting
        self.assertEqual(len(self.people.samples(alice["id"])), 3)
        self.people.add_samples(alice["id"], voice(0, 0.9), refs("m2", 4))
        self.assertEqual(len(self.people.samples(alice["id"])), 6)
        self.people.remove_samples(alice["id"], "m1", 0)
        left = self.people.samples(alice["id"])
        self.assertEqual({r["meeting"] for r in left}, {"m2"})
        self.assertEqual(self.people.summary()["people"][0]["sampleCount"], 3)

    def test_merge_and_delete(self):
        a = self.people.create("Alice")
        b = self.people.create("Alice (phone)")
        self.people.add_samples(a["id"], voice(0), refs("m1", 0))
        self.people.add_samples(b["id"], voice(0, 0.9), refs("m2", 1))
        merged = self.people.merge(b["id"], a["id"])
        self.assertEqual(merged["sampleCount"], 6)
        self.assertFalse((self.folder / f"{b['id']}.npz").exists())
        self.assertEqual([p["id"] for p in self.people.summary()["people"]], [a["id"]])
        self.people.delete(a["id"])
        self.assertFalse((self.folder / f"{a['id']}.npz").exists())
        self.assertEqual(self.people.summary()["people"], [])
        self.assertEqual(self.people.match(voice(0))["decision"], "none")
        self.assertNotIn(a["id"], (self.folder / "people.json").read_text(encoding="utf-8"))

    def test_the_samples_in_a_meeting_can_be_forgotten_for_one_speaker(self):
        one = [{"start": 1.0, "end": 4.0, "embedding": voice(0)[0]}]
        two = [{"start": 5.0, "end": 9.0, "embedding": voice(1)[0]}]
        pipeline.save_clusters(self.folder, {0: one, 1: two})
        pipeline.forget_clusters(self.folder, [0])
        self.assertEqual(pipeline.load_cluster(self.folder, 0), (None, []))
        self.assertEqual(len(pipeline.load_cluster(self.folder, 1)[0]), 1)
        pipeline.forget_clusters(self.folder, [1])
        self.assertFalse((self.folder / "clusters.npz").exists())

    def test_forgetting_a_speaker_of_a_text_that_is_not_shown(self):
        one = [{"start": 1.0, "end": 4.0, "embedding": voice(0)[0]}]
        two = [{"start": 5.0, "end": 9.0, "embedding": voice(1)[0]}]
        pipeline.save_clusters(self.folder, {0: one, 1: two})
        for ext in ("npz", "json"):
            shutil.copyfile(self.folder / f"clusters.{ext}", self.folder / f"clusters.large-v3-translate.{ext}")
        pipeline.forget_clusters(self.folder, [0], "large-v3-translate")
        with np.load(self.folder / "clusters.large-v3-translate.npz") as data:
            self.assertEqual(data.files, ["c1"])
        self.assertEqual(len(pipeline.load_cluster(self.folder, 0)[0]), 1)  # the text that is shown

    def test_deleting_a_person_removes_a_leftover_temporary_voice_file(self):
        alice = self.people.create("Alice")
        bob = self.people.create("Bob")
        self.people.add_samples(alice["id"], voice(0), refs("m1", 0))
        self.people.add_samples(bob["id"], voice(1), refs("m1", 1))
        # What a save leaves behind when the engine is ended in the middle of it.
        leftover = self.folder / f"{alice['id']}.4242.tmp.npz"
        shutil.copyfile(self.folder / f"{alice['id']}.npz", leftover)
        self.people.delete(alice["id"])
        self.assertFalse(leftover.exists())
        self.assertEqual(sorted(p.name for p in self.folder.iterdir()), [f"{bob['id']}.npz", "people.json"])

    def test_the_library_survives_a_restart_and_stays_bounded(self):
        alice = self.people.create("Alice")
        rng = np.random.default_rng(5)
        for i in range(70):
            noisy = voice(0, 0.9) + rng.standard_normal((3, 16)).astype(np.float32) * 0.05
            noisy /= np.linalg.norm(noisy, axis=1, keepdims=True)
            self.people.add_samples(alice["id"], noisy, refs(f"m{i}", 0))
        reopened = People(self.folder)
        self.assertEqual(len(reopened.samples(alice["id"])), 200)
        self.assertEqual(reopened.match(voice(0, 0.9))["personId"], alice["id"])

    def test_undo_puts_back_the_library_and_refuses_after_another_change(self):
        meeting = self.folder / "meeting"
        meeting.mkdir()
        (meeting / "clusters.npz").write_bytes(b"before")
        alice = self.people.create("Alice")
        self.people.add_samples(alice["id"], voice(0), refs("m1", 0))
        kept = self.people.keep(meeting)
        bob = self.people.create("Bob")
        self.people.add_samples(alice["id"], voice(1), refs("m2", 0))
        (meeting / "clusters.npz").write_bytes(b"after")
        rev = self.people._load_index()["rev"]
        with self.assertRaises(ValueError):
            self.people.put_back(kept["token"], meeting, rev - 1)
        self.assertGreater(self.people.put_back(kept["token"], meeting, rev)["rev"], rev)
        reopened = People(self.folder)
        self.assertEqual([p["name"] for p in reopened._load_index()["people"]], ["Alice"])
        self.assertEqual({one["meeting"] for one in reopened.samples(alice["id"])}, {"m1"})
        self.assertEqual((meeting / "clusters.npz").read_bytes(), b"before")
        self.assertFalse(list(self.folder.glob(f"{bob['id']}*")))

    def test_voice_samples_follow_a_meeting_that_is_split_and_joined_again(self):
        alice = self.people.create("Alice")
        bob = self.people.create("Bob")
        self.people.add_samples(alice["id"], voice(0), refs("whole", 0))
        self.people.add_samples(alice["id"], voice(0), refs("other", 0))
        before = self.people.samples(alice["id"])
        self.people.keep(self.folder)
        last = max(r["end"] for r in refs("whole", 0))
        parts = [{"meeting": "a", "start": 0.0, "end": 2.0}, {"meeting": "b", "start": 2.0, "end": last + 1}]
        self.people.follow_split("whole", parts)
        moved = self.people.samples(alice["id"])
        self.assertEqual({r["meeting"] for r in moved}, {"a", "b", "other"})
        self.assertEqual(min(r["start"] for r in moved if r["meeting"] == "b"), 0.0)
        self.assertEqual(self.people.kept, {}, "an older undo would bring the old names back")
        self.people.follow_split("whole", parts)
        self.assertEqual(self.people.samples(alice["id"]), moved, "doing it twice changes nothing")
        # In part b somebody else got the name of this speaker since.
        self.people.add_samples(bob["id"], voice(1), refs("b", 0))
        self.people.follow_join("whole", parts, {"0": alice["id"]})
        self.assertEqual({r["meeting"] for r in self.people.samples(alice["id"])}, {"whole", "other"})
        self.assertEqual(len(self.people.samples(alice["id"])), len(before))
        self.assertEqual(self.people.samples(bob["id"]), [])
        self.assertEqual(self.people.summary()["people"][1]["sampleCount"], 0)

    def test_deleting_a_person_forgets_every_kept_voice(self):
        meeting = self.folder / "meeting"
        meeting.mkdir()
        alice = self.people.create("Alice")
        self.people.add_samples(alice["id"], voice(0), refs("m1", 0))
        self.people.keep(meeting)
        self.people.delete(alice["id"])
        self.assertEqual(self.people.kept, {})


class ImportTests(unittest.TestCase):
    def setUp(self):
        self.folder = Path(tempfile.mkdtemp(prefix="nottee-import-"))

    def tearDown(self):
        shutil.rmtree(self.folder, ignore_errors=True)

    def test_a_stereo_file_becomes_one_track_with_its_waveform(self):
        import soundfile as sf

        t = np.arange(44100 * 3) / 44100
        tone = (0.5 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)
        sf.write(str(self.folder / "in.wav"), np.stack([tone, tone], axis=1), 44100)
        done = importer.convert(self.folder / "in.wav", self.folder / "out")
        self.assertAlmostEqual(done["durationMs"], 3000, delta=30)
        data, rate = sf.read(str(self.folder / "out" / "system.flac"), dtype="float32")
        self.assertEqual((rate, data.ndim), (16000, 1))
        self.assertAlmostEqual(float(np.abs(data).max()), 0.5, delta=0.05)
        peaks = json.loads((self.folder / "out" / "peaks.json").read_text("utf-8"))
        self.assertAlmostEqual(len(peaks["system"]), 75, delta=2)
        self.assertGreater(min(peaks["system"][2:-2]), 100)

    def test_no_sound_no_file_and_no_playlist(self):
        cases = {
            "text.mp3": b"this is not a sound file at all " * 50,
            "list.m3u8": b"#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nin.ts\n#EXT-X-ENDLIST\n",
            "list.txt": b"ffconcat version 1.0\nfile 'in.wav'\n",
        }
        for name, content in cases.items():
            (self.folder / name).write_bytes(content)
            with self.subTest(name), self.assertRaises(ValueError):
                importer.convert(self.folder / name, self.folder / "out")
            self.assertEqual(list((self.folder / "out").glob("*")), [])


class RegroupTests(unittest.TestCase):
    """Joining the splitter's many groups back into people, by voice."""

    @staticmethod
    def voice(seed: int, noise: float, rng) -> np.ndarray:
        base = np.random.default_rng(seed).normal(size=256)
        v = base / np.linalg.norm(base) + rng.normal(size=256) * noise / 16
        return (v / np.linalg.norm(v)).astype(np.float32)

    def meeting(self):
        """Three people; the splitter gave every turn a group of its own."""
        rng = np.random.default_rng(7)
        turns, vectors, who = [], [], []
        t = 0.0
        for index in range(60):
            person = (0, 0, 1, 0, 1, 2)[index % 6]
            length = 4.0 if index % 5 else 0.6  # some turns are too short for a sample
            turns.append({"start": t, "end": t + length, "speaker": index})
            vectors.append(self.voice(person, 0.5, rng) if length >= 1.0 else None)
            who.append(person)
            t += length + 0.3
        return turns, vectors, who

    def test_fragments_of_one_voice_become_one_group(self):
        from nottee_engine.speakers import regroup_labels

        turns, vectors, who = self.meeting()
        labels = regroup_labels(turns, vectors)
        self.assertEqual(len(set(labels)), 3)
        for person in range(3):
            mine = {labels[i] for i in range(len(turns)) if who[i] == person and vectors[i] is not None}
            self.assertEqual(len(mine), 1, f"person {person} is spread over {mine}")
        self.assertEqual(labels[0], 0, "groups are numbered in the order they first speak")

    def test_different_voices_stay_apart(self):
        from nottee_engine.speakers import regroup_labels

        rng = np.random.default_rng(3)
        turns = [{"start": i * 5.0, "end": i * 5.0 + 4.0, "speaker": i % 2} for i in range(20)]
        vectors = [self.voice(i % 2, 0.5, rng) for i in range(20)]
        self.assertEqual(regroup_labels(turns, vectors), [i % 2 for i in range(20)])

    def test_a_short_leftover_joins_the_nearest_voice_only_when_close(self):
        from nottee_engine.speakers import regroup_labels

        rng = np.random.default_rng(5)
        turns = [{"start": i * 5.0, "end": i * 5.0 + 4.0, "speaker": 0} for i in range(10)]
        vectors = [self.voice(0, 0.5, rng) for _ in range(10)]
        # A noisy bit of the same voice, and a stranger who says one sentence.
        turns += [{"start": 60.0, "end": 62.0, "speaker": 5}, {"start": 70.0, "end": 73.0, "speaker": 6}]
        vectors += [self.voice(0, 1.6, rng), self.voice(9, 0.5, rng)]
        labels = regroup_labels(turns, vectors)
        self.assertEqual(labels[10], labels[0])
        self.assertNotEqual(labels[11], labels[0])

    def test_a_turn_without_a_sample_goes_with_its_neighbour(self):
        from nottee_engine.speakers import regroup_labels

        rng = np.random.default_rng(1)
        turns = [
            {"start": 0.0, "end": 30.0, "speaker": 0},
            {"start": 30.4, "end": 30.9, "speaker": 1},
            {"start": 100.0, "end": 100.5, "speaker": 2},
            {"start": 200.0, "end": 230.0, "speaker": 3},
        ]
        vectors = [self.voice(0, 0.3, rng), None, None, self.voice(1, 0.3, rng)]
        labels = regroup_labels(turns, vectors)
        self.assertEqual(labels[1], labels[0])
        self.assertNotIn(labels[2], (labels[0], labels[3]), "nobody spoke near it: it stays on its own")


class VoiceGroupTests(unittest.TestCase):
    """Groups from one voice embedding for every second (voices.py)."""

    @staticmethod
    def voices(sizes, spread=0.9, seed=2):
        rng = np.random.default_rng(seed)
        centres = np.random.default_rng(77).normal(size=(len(sizes), 64))
        rows, who = [], []
        for person, size in enumerate(sizes):
            rows.append(centres[person] + rng.normal(size=(size, 64)) * spread)
            who += [person] * size
        rows = np.vstack(rows)
        return rows / np.linalg.norm(rows, axis=1, keepdims=True), np.array(who)

    def same_groups(self, labels, who):
        self.assertEqual(len(set(zip(labels.tolist(), who.tolist(), strict=True))), len(set(who.tolist())))

    def test_the_number_the_owner_gave_is_used(self):
        from nottee_engine import voices

        vectors, who = self.voices([60, 40, 25, 80])
        labels = voices.cluster(vectors, 4)
        self.same_groups(labels, who)
        self.assertEqual(len(set(voices.cluster(vectors, 2).tolist())), 2)

    def test_more_people_than_before_are_found_but_never_fewer(self):
        from nottee_engine import voices

        vectors, who = self.voices([60, 50, 70])
        self.same_groups(voices.find_groups(vectors, 1), who)
        self.assertIsNone(voices.find_groups(vectors, 3), "no more than before: the grouping by turns stays")
        self.assertIsNone(voices.find_groups(vectors, 5))

    def test_one_person_alone_is_not_cut_in_two(self):
        from nottee_engine import voices

        for size in (45, 120, 400):
            vectors, _ = self.voices([size], seed=size)
            self.assertIsNone(voices.find_groups(vectors, 1), f"{size} windows of one voice")
        self.assertIsNone(voices.find_groups(self.voices([20, 15])[0], 1), "too little speech to say")

    def test_a_long_meeting_is_grouped_from_a_part_of_its_windows(self):
        from nottee_engine import voices

        vectors, who = self.voices([1500, 900])
        self.same_groups(voices.cluster(vectors, 2), who)
        long = voices.windows([{"start": 0.0, "end": 4 * 3600.0}])
        self.assertLessEqual(len(long), voices.MOST_WINDOWS + 1)

    def test_a_turn_is_cut_where_the_voice_changes(self):
        from nottee_engine import voices

        turns = [
            {"start": 0.0, "end": 10.0, "speaker": 0},
            {"start": 10.5, "end": 11.0, "speaker": 0},
            {"start": 12.0, "end": 18.0, "speaker": 0},
        ]
        places = voices.windows(turns)
        self.assertTrue(all(turns[i]["start"] <= s < e <= turns[i]["end"] for s, e, _, i in places))
        labels = [7 if c < 5 or i == 2 else 3 for _, _, c, i in places]
        labels[2] = 3  # one second alone is no change of speaker
        out = voices.cut_turns(turns, places, labels)
        self.assertEqual([t["speaker"] for t in out], [0, 1, 1, 0])
        self.assertAlmostEqual(out[0]["end"], 5.0, delta=0.6)
        self.assertEqual(out[0]["end"], out[1]["start"])
        self.assertEqual([bool(t.get("cut")) for t in out], [False, True, False, False])
        self.assertEqual(sum(t["end"] - t["start"] for t in out), 16.5)


class ModelDownloadTests(unittest.TestCase):
    """The download of a model goes on where it was cut off (preflight.py)."""

    def setUp(self):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        import fetch_wheels

        self.folder = Path(tempfile.mkdtemp(prefix="nottee-model-"))
        self.addCleanup(shutil.rmtree, self.folder, True)
        self.model = os.urandom(1000) * 40
        self.sent, self.allowed = [], 10**9
        test = self

        class Server(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                if self.path.endswith("config.json"):
                    body, status = b"{}", 200
                else:
                    first, last = (int(x) for x in self.headers["Range"].removeprefix("bytes=").split("-"))
                    if test.allowed <= 0:
                        self.send_error(503)
                        return
                    body, status = test.model[first : last + 1], 206
                    test.allowed -= 1
                    test.sent.append((first, len(body)))
                self.send_response(status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Server)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        for target, name, value in (
            (fetch_wheels, "PIECE", 4000),
            (fetch_wheels, "TRIES", 1),
            (preflight, "MODEL_CONNECTIONS", 1),
            (preflight, "HUGGING_FACE", f"http://127.0.0.1:{server.server_port}/"),
        ):
            patch = mock.patch.object(target, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def spec(self, **more):
        import hashlib

        return {
            "repo": "some/model",
            "revision": "abc",
            "dir": self.folder / "faster-whisper-x",
            "files": ["config.json", "model.bin"],
            "size": len(self.model) + 2,
            "model_bin_size": len(self.model),
            "model_bin_sha256": hashlib.sha256(self.model).hexdigest(),
            "small_sha256": {"config.json": hashlib.sha256(b"{}").hexdigest()},
            **more,
        }

    def test_a_download_that_was_cut_off_goes_on(self):
        spec = self.spec()
        self.allowed = 4
        with self.assertRaises(RuntimeError):
            preflight.download_whisper(spec)
        self.assertFalse(preflight.whisper_present(spec))
        self.assertTrue((spec["dir"] / preflight.UNFINISHED).exists())
        self.assertEqual(len(self.sent), 4)
        self.allowed = 10**9
        preflight.download_whisper(spec)
        self.assertEqual(sorted(self.sent), [(i * 4000, 4000) for i in range(10)], "no piece came twice")
        self.assertEqual((spec["dir"] / "model.bin").read_bytes(), self.model)
        self.assertEqual(sorted(p.name for p in spec["dir"].iterdir()), ["config.json", "model.bin"])
        self.assertTrue(preflight.whisper_present(spec))

    def test_the_small_files_are_checked_too(self):
        spec = self.spec(small_sha256={"config.json": "0" * 64})
        with self.assertRaisesRegex(RuntimeError, "config.json: the checksum"):
            preflight.download_whisper(spec)
        self.assertEqual([p.name for p in spec["dir"].iterdir()], [preflight.UNFINISHED])
        # One that is there and was changed is fetched again.
        spec = self.spec()
        (spec["dir"] / "config.json").write_text("something else")
        preflight.download_whisper(spec)
        self.assertEqual((spec["dir"] / "config.json").read_bytes(), b"{}")
        for real in (preflight.WHISPER, *preflight.MORE_WHISPER.values()):
            self.assertEqual({"model.bin", *real["small_sha256"]}, set(real["files"]))

    def test_a_file_with_another_checksum_is_thrown_away(self):
        spec = self.spec(model_bin_sha256="0" * 64)
        with self.assertRaisesRegex(RuntimeError, "published checksum"):
            preflight.download_whisper(spec)
        self.assertFalse((spec["dir"] / "model.bin").exists())
        self.assertFalse(preflight.whisper_present(spec))


class PlacingTests(unittest.TestCase):
    """Short lines go to the voice they sound like (placing.py). The sound here
    is a number for each person, and the "embedding" reads it back."""

    RATE = 16000

    def meeting(self, spans, seconds=40):
        audio = np.zeros(seconds * self.RATE, dtype=np.float32)
        for start, end, person in spans:
            audio[int(start * self.RATE) : int(end * self.RATE)] = person
        return audio

    @staticmethod
    def embed(piece):
        # As many parts of each voice as there is of each person in the piece.
        out = np.array([np.mean(piece == person) for person in (1, 2, 3)], dtype=np.float32)
        norm = float(np.linalg.norm(out))
        return out / norm if norm else None

    def place(self, audio, lines, turns=None):
        from nottee_engine import placing

        turns = turns or [{"start": 0.0, "end": 10.0, "speaker": 0}, {"start": 10.0, "end": 20.0, "speaker": 1}]
        return placing.place(audio, turns, lines, self.embed)

    def test_a_short_line_goes_to_the_voice_and_a_long_one_stays(self):
        audio = self.meeting([(0, 10, 1), (10, 20, 2), (4, 5, 2), (6, 9, 2)])
        out = self.place(
            audio,
            [
                {"start": 4.0, "end": 5.0, "cluster": 0},
                {"start": 1.0, "end": 2.0, "cluster": 0},
                {"start": 6.0, "end": 9.0, "cluster": 0},
            ],
        )
        self.assertEqual([s["cluster"] for s in out], [1, 0, 0])
        self.assertFalse(any(s.get("unsure") for s in out))

    def test_a_line_that_fits_two_people_stays_and_is_marked(self):
        audio = self.meeting([(0, 10, 1), (10, 20, 2), (4.4, 5, 2)])
        [line] = self.place(audio, [{"start": 4.0, "end": 5.0, "cluster": 0}])
        self.assertEqual((line["cluster"], line["unsure"]), (0, True))

    def test_a_profile_comes_from_where_nobody_else_speaks(self):
        from nottee_engine import placing

        audio = self.meeting([(0, 10, 1), (10, 20, 2)])
        turns = [
            {"start": 0.0, "end": 14.0, "speaker": 0},
            {"start": 10.0, "end": 20.0, "speaker": 1},
            {"start": 2.0, "end": 2.4, "speaker": 2},
        ]
        known = placing.profiles(audio, turns, self.embed)
        self.assertEqual(sorted(known), [0, 1], "a voice never heard alone has no profile")
        self.assertAlmostEqual(float(known[0][0]), 1.0, places=5)
        self.assertAlmostEqual(float(known[1][1]), 1.0, places=5)

    def test_nothing_changes_with_one_person_or_without_a_group(self):
        audio = self.meeting([(0, 20, 1)])
        lines = [{"start": 1.0, "end": 2.0, "cluster": 0}]
        self.assertEqual(self.place(audio, lines, [{"start": 0.0, "end": 20.0, "speaker": 0}]), lines)
        lines = [{"start": 30.0, "end": 31.0, "cluster": None}]
        self.assertEqual(self.place(self.meeting([(0, 10, 1), (10, 20, 2)]), lines), lines)


class SortAgainTests(unittest.TestCase):
    """The voices sorted anew without Whisper (regroup.py)."""

    @staticmethod
    def line(start, words, **more):
        times = [{"start": start + i, "end": start + i + 0.9, "word": f" {w}"} for i, w in enumerate(words.split())]
        return {"start": start, "end": times[-1]["end"], "text": words, "words": times, **more}

    def test_pieces_are_joined_cut_anew_and_a_checked_line_is_left_whole(self):
        from nottee_engine.regroup import new_lines

        lines = [
            self.line(0.0, "one two three", whole=0, old=0),
            self.line(3.0, "four five six", whole=0, old=1),
            self.line(10.0, "seven eight nine ten", whole=1, old=2, checked=True),
            self.line(20.0, "from before", old=3),
        ]
        turns = [
            {"start": 0.0, "end": 4.0, "speaker": 0},
            {"start": 4.0, "end": 6.0, "speaker": 1},
            {"start": 10.0, "end": 11.0, "speaker": 0},
            {"start": 11.0, "end": 14.0, "speaker": 1},
            {"start": 20.0, "end": 23.0, "speaker": 1},
        ]
        out = new_lines(lines, turns)
        self.assertEqual(
            [(s["text"], s["cluster"]) for s in out],
            [("one two three four", 0), ("five six", 1), ("seven eight nine ten", 1), ("from before", 1)],
        )
        self.assertEqual(out[2]["old"], 2)
        self.assertEqual(len(out[2]["words"]), 4)
        # Everybody in one group again: the pieces are one line again.
        back = new_lines(out[:2], [{"start": 0.0, "end": 6.0, "speaker": 0}])
        self.assertEqual([s["text"] for s in back], ["one two three four five six"])

    def test_turns_cut_by_an_earlier_grouping_are_whole_again(self):
        from nottee_engine.regroup import whole_turns

        turns = [
            {"start": 0.0, "end": 4.0},
            {"start": 4.0, "end": 9.0, "cut": True},
            {"start": 9.0, "end": 12.0},
        ]
        # The border at 9 seconds is the splitter's own, so it stays.
        self.assertEqual([(t["start"], t["end"]) for t in whole_turns(turns)], [(0.0, 9.0), (9.0, 12.0)])


class LongTurnTests(unittest.TestCase):
    def test_a_normal_turn_is_embedded_whole_and_a_very_long_one_in_part(self):
        from nottee_engine.speakers import EMBED_MAX_S, turn_audio

        audio = np.arange(RATE * 900, dtype=np.float32)
        normal = turn_audio(audio, 10.0, 55.5)
        np.testing.assert_array_equal(normal, audio[10 * RATE : int(55.5 * RATE)])
        whole_minute = turn_audio(audio, 100.0, 100.0 + EMBED_MAX_S)
        self.assertEqual(len(whole_minute), int(EMBED_MAX_S * RATE))
        long = turn_audio(audio, 100.0, 700.0)
        self.assertEqual(len(long), int(EMBED_MAX_S * RATE))
        self.assertEqual(int(long[0]), int((400.0 - EMBED_MAX_S / 2) * RATE), "the middle of the turn is taken")


class FakeChild:
    """A transcription process that writes `result` and ends with `code`."""

    def __init__(self, folder: Path, result, code: int):
        if result is not None:
            pipeline.write_json_atomic(folder / "result.json", result)
        self.stdout = ['{"progress": 0.5, "step": "Transcribing"}\n']
        self.code = code

    def wait(self):
        return self.code

    def poll(self):
        return self.code

    def kill(self):
        pass


class JobTests(unittest.TestCase):
    """What the engine makes of the way a transcription process ended."""

    def setUp(self):
        self.folder = Path(tempfile.mkdtemp(prefix="nottee-job-"))
        self.popen = api.subprocess.Popen

    def tearDown(self):
        api.subprocess.Popen = self.popen
        shutil.rmtree(self.folder, ignore_errors=True)

    def run_job(self, result, code: int) -> dict:
        api.subprocess.Popen = lambda *args, **kwargs: FakeChild(self.folder, result, code)
        jobs = api.Jobs()
        job = jobs.add({"meetingId": "m1", "dir": str(self.folder)})
        deadline = time.time() + 10
        while jobs.get(job["id"])["state"] in ("queued", "running") and time.time() < deadline:
            time.sleep(0.02)
        return jobs.get(job["id"])

    def test_a_finished_result_counts_even_when_the_process_then_ends_badly(self):
        job = self.run_job({"ok": True, "segments": [], "durationMs": 1000}, 0xC0000005 - (1 << 32))
        self.assertEqual((job["state"], job["error"], job["reason"]), ("done", "", ""))
        self.assertTrue((self.folder / "result.json").is_file())

    def test_a_crash_without_a_result_is_still_a_crash(self):
        job = self.run_job(None, 0xC0000005 - (1 << 32))
        self.assertEqual((job["state"], job["reason"]), ("error", "crashed"))
        self.assertIn("0xc0000005", job["error"])

    def test_a_result_that_reports_a_failure_is_not_taken_as_done(self):
        job = self.run_job({"ok": False, "error": "RuntimeError: no audio"}, 1)
        self.assertEqual(job["state"], "error")


class PipelineTests(unittest.TestCase):
    def words(self, *pairs):
        return [{"start": s, "end": s + 0.4, "word": f" {w}"} for s, w in pairs]

    def test_a_line_is_cut_where_the_speaker_changes(self):
        turns = [{"start": 0.0, "end": 2.0, "speaker": 0}, {"start": 2.2, "end": 5.0, "speaker": 1}]
        segment = {
            "start": 0.0,
            "end": 5.0,
            "text": "good morning thank you very much",
            "words": self.words(
                (0.1, "good"), (0.6, "morning"), (2.3, "thank"), (2.8, "you"), (3.3, "very"), (3.8, "much")
            ),
        }
        parts = pipeline.split_by_speaker(segment, turns)
        self.assertEqual([(p["cluster"], p["text"]) for p in parts], [(0, "good morning"), (1, "thank you very much")])
        self.assertEqual(parts[1]["start"], 2.3)

    def test_one_stray_word_is_not_a_speaker_change(self):
        turns = [
            {"start": 0.0, "end": 1.4, "speaker": 0},
            {"start": 1.4, "end": 1.9, "speaker": 1},
            {"start": 1.9, "end": 5.0, "speaker": 0},
        ]
        segment = {
            "start": 0.0,
            "end": 4.0,
            "text": "one two three four five",
            "words": self.words((0.1, "one"), (0.7, "two"), (1.45, "three"), (2.0, "four"), (2.6, "five")),
        }
        parts = pipeline.split_by_speaker(segment, turns)
        self.assertEqual(len(parts), 1)
        self.assertEqual(parts[0]["cluster"], 0)

    def test_lines_without_words_or_speakers(self):
        segment = {"start": 1.0, "end": 2.0, "text": "hello", "words": []}
        self.assertIsNone(pipeline.split_by_speaker(segment, [])[0]["cluster"])
        # Words without a length say nothing about where they were spoken.
        both = [{"start": 0.0, "end": 2.0, "speaker": 4}, {"start": 2.0, "end": 3.0, "speaker": 5}]
        words = [{"start": 0.1, "end": 1.9, "word": " a"}] + [{"start": 2.5, "end": 2.5, "word": " b"}] * 3
        flat = {"start": 0.1, "end": 2.5, "text": "a b b b", "words": words}
        self.assertEqual([p["cluster"] for p in pipeline.split_by_speaker(flat, both)], [4])
        # Nor is a fifth of a second cut off as somebody else's.
        words = [{"start": i * 0.5, "end": i * 0.5 + 0.5, "word": " a"} for i in range(4)]
        words += [{"start": 2.0 + i * 0.1, "end": 2.1 + i * 0.1, "word": " b"} for i in range(2)]
        brief = {"start": 0.0, "end": 2.2, "text": "a a a a b b", "words": words}
        self.assertEqual([p["cluster"] for p in pipeline.split_by_speaker(brief, both)], [4])
        turns = [{"start": 0.0, "end": 3.0, "speaker": 4}]
        self.assertEqual(pipeline.split_by_speaker(segment, turns)[0]["cluster"], 4)
        far = {"start": 20.0, "end": 21.0, "text": "late", "words": []}
        self.assertIsNone(pipeline.split_by_speaker(far, turns)[0]["cluster"])

    def meeting_folder(self) -> Path:
        folder = Path(tempfile.mkdtemp(prefix="nottee-pipe-"))
        for seed, track in enumerate(("mic", "system")):
            tone = (tone_bursts(8, RATE, 90 + seed) * 32767).astype(np.int16)
            sf.write(str(folder / f"{track}.flac"), tone, RATE, format="FLAC", subtype="PCM_16")
        return folder

    def test_the_second_pass_reports_progress_like_the_first(self):
        folder = self.meeting_folder()
        emitted = []
        original_emit, original_transcribe = pipeline.emit, pipeline.Transcriber.transcribe

        def transcribe(self, audio, language, task, progress=None, hints=""):
            if progress:
                progress(0.5)  # the stand-in for Whisper reports nothing by itself
            return original_transcribe(self, audio, language, task, progress, hints)

        pipeline.emit = lambda progress, step: emitted.append((round(float(progress), 3), step))
        pipeline.Transcriber.transcribe = transcribe
        try:
            result = pipeline.process({"dir": str(folder), "keepOriginal": True, "task": "translate"})
        finally:
            pipeline.emit, pipeline.Transcriber.transcribe = original_emit, original_transcribe
            shutil.rmtree(folder, ignore_errors=True)
        self.assertTrue(result["ok"])
        self.assertGreater(len(result["original"]), 0)
        second = [(p, step) for p, step in emitted if step.startswith("Writing the text as spoken")]
        self.assertEqual(len({step for _, step in second}), 2, "one step per track")
        self.assertEqual(len(second), 4, "each track reports its start and how far it is")
        self.assertEqual(len({p for p, _ in second}), 4, "and the number moves every time")
        self.assertEqual([p for p, _ in emitted], sorted(p for p, _ in emitted), "progress never goes back")

    def test_a_result_on_disk_is_not_replaced_when_the_last_message_cannot_be_sent(self):
        folder = self.meeting_folder()
        job_file = folder / "job.json"
        pipeline.write_json_atomic(job_file, {"dir": str(folder)})
        original_emit, argv, beat = pipeline.emit, sys.argv, pipeline._signs_of_life
        pipeline._signs_of_life = lambda: None  # no thread that prints for the rest of the tests

        def emit(progress, step):
            if progress >= 1.0:
                raise OSError(22, "the engine is not listening any more")

        pipeline.emit = emit
        sys.argv = ["pipeline", str(job_file)]
        try:
            code = pipeline.main()
            result = pipeline.read_json(folder / "result.json")
        finally:
            pipeline.emit, sys.argv, pipeline._signs_of_life = original_emit, argv, beat
            shutil.rmtree(folder, ignore_errors=True)
        self.assertEqual(code, 0)
        self.assertTrue(result["ok"])

    def test_cluster_samples_are_saved_merged_and_matched(self):
        folder = Path(tempfile.mkdtemp(prefix="nottee-clu-"))
        try:
            samples = {
                0: [{"start": 1.0, "end": 4.0, "embedding": voice(0)[0]}],
                1: [
                    {"start": 5.0, "end": 9.0, "embedding": voice(1)[0]},
                    {"start": 12.0, "end": 15.0, "embedding": voice(1)[0]},
                ],
            }
            pipeline.save_clusters(folder, samples)
            embeddings, where = pipeline.load_cluster(folder, 1)
            self.assertEqual(embeddings.shape, (2, 16))
            self.assertEqual(where[0], {"start": 5.0, "end": 9.0})
            people = People(folder / "people")
            alice = people.create("Alice")
            people.add_samples(alice["id"], voice(0), refs("m0", 0))
            matches = pipeline.match_clusters(folder, people)
            self.assertEqual(matches["0"]["decision"], "auto")
            self.assertEqual(matches["1"]["decision"], "none")
            self.assertEqual(pipeline.match_clusters(folder, people, {"0": [alice["id"]]})["0"]["decision"], "none")
            pipeline.merge_clusters(folder, 0, 1)
            merged, where = pipeline.load_cluster(folder, 1)
            self.assertEqual((merged.shape[0], len(where)), (3, 3))
            self.assertIsNone(pipeline.load_cluster(folder, 0)[0])
        finally:
            shutil.rmtree(folder, ignore_errors=True)


class NameSpellingTests(unittest.TestCase):
    """The owner's names are never given to Whisper (that cost more than half
    of a real meeting's text); near misses are respelled afterwards."""

    HINTS = "Arjun Harikumar Saijan Bhamik Bhanid Monique Fernando coral invoice"

    def line(self, text: str) -> dict:
        return {
            "start": 0.0,
            "end": 2.0,
            "text": text,
            "words": [{"start": 0.0, "end": 0.1, "word": f" {w}"} for w in text.split()],
        }

    def test_a_near_miss_of_a_name_is_respelled_with_its_words(self):
        lines = [self.line("So Arjoun, did Sayjan and Firnandu call Moniq?")]
        changed = respell(lines, self.HINTS)
        self.assertEqual(lines[0]["text"], "So Arjun, did Saijan and Fernando call Monique?")
        self.assertEqual(changed, {"Arjoun": "Arjun", "Sayjan": "Saijan", "Firnandu": "Fernando", "Moniq": "Monique"})
        self.assertEqual([w["word"] for w in lines[0]["words"]][1:4], [" Arjun,", " did", " Saijan"])
        self.assertEqual(lines[0]["words"][1]["end"], 0.1, "times stay as they are")

    def test_what_is_not_clearly_a_name_is_left_alone(self):
        for text in (
            "Invoices are due. Novel idea, that.",  # a sentence starts with a capital anyway
            "we sent the invoices and a novel today",  # Whisper did not write it as a name
            "Ask Bhanik about it",  # as close to Bhamik as to Bhanid
            "Ask Arjun and Bhanid about it",  # already spelled the owner's way
            "Ask Anna and Jim about it",  # too short, too far
            "Ask Sharon and Jameson about it",
        ):
            lines = [self.line(text)]
            self.assertEqual(respell(lines, self.HINTS), {}, text)
            self.assertEqual(lines[0]["text"], text)
        self.assertEqual(respell([self.line("Ask Arjoun")], ""), {})

    def test_a_name_typed_in_small_letters_keeps_its_capital(self):
        lines = [self.line("Then Corel said yes")]
        self.assertEqual(respell(lines, self.HINTS), {"Corel": "Coral"})
        self.assertEqual(lines[0]["text"], "Then Coral said yes")

    def test_whisper_gets_no_hotwords_and_no_prompt(self):
        class Word:
            start, end, word = 0.0, 0.4, " Arjoun"

        class Segment:
            start, end, text, words = 0.0, 1.0, " Hello Arjoun", [Word(), Word()]

        class Info:
            language, language_probability = "en", 0.99

        class Model:
            def transcribe(self, audio, **options):
                self.options = options
                return [Segment()], Info()

        transcriber = Transcriber()
        transcriber.model = Model()
        with mock.patch("nottee_engine.transcriber.stub_mode", return_value=False):
            lines, info = transcriber.transcribe(np.zeros(RATE, dtype=np.float32), None, "translate", hints=self.HINTS)
        for option in ("hotwords", "initial_prompt", "prefix"):
            self.assertNotIn(option, transcriber.model.options)
        self.assertEqual(lines[0]["text"], "Hello Arjun")
        self.assertEqual(info["respelled"], {"Arjoun": "Arjun"})

    def test_the_result_says_what_was_respelled(self):
        folder = PipelineTests.meeting_folder(self)
        try:
            result = pipeline.process({"dir": str(folder), "task": "translate", "hints": self.HINTS})
        finally:
            shutil.rmtree(folder, ignore_errors=True)
        self.assertEqual(result["whisper"]["hints"], self.HINTS)
        self.assertEqual(result["whisper"]["respelled"], {})


class NoGraphicsCardTests(unittest.TestCase):
    """A PC without an NVIDIA card: the setup goes on without NVIDIA's
    packages (exit code 3), and Whisper goes straight to the processor."""

    def run_preflight(self, **env):
        return subprocess.run(
            [sys.executable, str(ROOT / "engine" / "preflight.py"), "--check-driver"],
            capture_output=True,
            text=True,
            env={**os.environ, **env},
        )

    def test_setup_goes_on_without_a_card(self):
        done = self.run_preflight(NOTTEE_NO_GPU="1")
        self.assertEqual(done.returncode, 3, done.stdout + done.stderr)
        setup = (ROOT / "engine" / "setup.cmd").read_text(encoding="ascii")
        self.assertLess(setup.index("if errorlevel 3 goto no_nvidia"), setup.index("if errorlevel 1 goto fail"))

    def test_whisper_does_not_try_the_card(self):
        tried, notes = self.load_whisper(card=False, libraries=False)
        self.assertEqual((tried, notes), ([("cpu", "int8")], []))

    def test_a_card_added_after_the_setup(self):
        """NVIDIA's libraries are missing: the processor writes, and says why."""
        tried, notes = self.load_whisper(card=True, libraries=False)
        self.assertEqual(tried, [("cpu", "int8")])
        self.assertIn("Repair engine", notes[0])
        tried, notes = self.load_whisper(card=True, libraries=True)
        self.assertEqual((tried, notes), ([("cuda", "int8")], []))

    def load_whisper(self, card, libraries):
        from nottee_engine import transcriber

        tried = []

        class Model:
            def __init__(self, _path, device, compute_type, **_):
                tried.append((device, compute_type))
                self.model = types.SimpleNamespace(compute_type=compute_type)

        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "model.bin").write_bytes(b"x")
            with (
                mock.patch.object(transcriber, "query_gpu", return_value={"name": "a card"} if card else None),
                mock.patch.object(transcriber, "nvidia_libraries_there", return_value=libraries),
                mock.patch.dict(sys.modules, {"faster_whisper": types.SimpleNamespace(WhisperModel=Model)}),
                mock.patch.object(transcriber, "stub_mode", return_value=False),
                mock.patch.object(transcriber, "whisper_dir", return_value=Path(folder)),
            ):
                whisper = transcriber.Transcriber()
                whisper.load()
        return tried, whisper.notes


class SetupModelsTests(unittest.TestCase):
    """The model step of engine\\setup.cmd (preflight.py --download-models):
    its exit code decides whether the setup says "finished"."""

    def run_step(self, assume_yes: bool, present: bool, answer: str = "yes", fails: bool = True) -> tuple[int, str]:
        said: list[str] = []
        folder = Path(tempfile.mkdtemp(prefix="nottee-models-"))

        def fetch(*_args, **_kwargs):
            if fails:
                raise OSError("no connection")

        patches = {
            "MODELS_DIR": folder,
            "REPORT_PATH": folder / "report.md",
            "setup_console": lambda: None,
            "say": lambda text="": said.append(str(text)),
            "whisper_present": lambda: present,
            "file_present": lambda spec: present,
            "download_whisper": fetch,
            "download_segmentation": fetch,
            "download_file": fetch,
            "ask_yes_no": lambda *_args, **_kwargs: answer,
        }
        try:
            with mock.patch.multiple(preflight, **patches):
                return preflight.download_models(assume_yes), "\n".join(said)
        finally:
            shutil.rmtree(folder, ignore_errors=True)

    def test_models_that_are_there_end_well(self):
        code, said = self.run_step(assume_yes=True, present=True)
        self.assertEqual(code, 0)
        self.assertIn("All models are in", said)

    def test_a_failed_download_is_an_error(self):
        for assume_yes in (True, False):
            code, said = self.run_step(assume_yes=assume_yes, present=False)
            self.assertEqual(code, 1, f"assume_yes={assume_yes}")
            self.assertIn("DOWNLOAD FAILED", said)
            self.assertIn("Not downloaded:", said)

    def test_the_bytes_of_the_models_are_counted_across_all_of_them(self):
        """The lines the window makes its progress bar from."""
        folder = Path(tempfile.mkdtemp(prefix="nottee-meter-"))
        lines: list[str] = []
        try:
            whisper = {"size": 1000, "dir": folder / "whisper"}
            speaker = {"size": 50, "path": folder / "speaker" / "a.onnx"}
            (folder / "speaker").mkdir()
            (folder / "speaker" / "there.onnx").write_bytes(b"x" * 500)
            meter = preflight.ModelMeter([whisper, speaker])
            with mock.patch("builtins.print", lambda text, **_: lines.append(text)):
                meter.begin(whisper)
                meter._show()
                # The pieces are on the disk, and for a moment the whole file too.
                (folder / "whisper").mkdir()
                (folder / "whisper" / "model.bin.part.0").write_bytes(b"x" * 400)
                meter._show()
                (folder / "whisper" / "model.bin.part").write_bytes(b"x" * 900)
                meter._show()
                meter.end(whisper)
                meter.begin(speaker)
                (folder / "speaker" / "a.onnx.part").write_bytes(b"x" * 20)
                meter._show()
                meter.end(speaker)
                meter._show()
        finally:
            shutil.rmtree(folder, ignore_errors=True)
        self.assertEqual(
            lines, ["MODELS 0 1050", "MODELS 400 1050", "MODELS 1000 1050", "MODELS 1020 1050", "MODELS 1050 1050"]
        )

    def test_saying_no_is_not_an_error(self):
        code, said = self.run_step(assume_yes=False, present=False, answer="no")
        self.assertEqual(code, 0)
        self.assertNotIn("DOWNLOAD FAILED", said)

    def test_agreed_beforehand_and_still_missing_is_an_error(self):
        # The download "worked" but the files are not there (or the disk is full).
        code, _ = self.run_step(assume_yes=True, present=False, fails=False)
        self.assertEqual(code, 1)


class Teaching(unittest.TestCase):
    """The owner says who speaks in a stretch (teach.py)."""

    def setUp(self):
        self.audio = np.zeros(TARGET_RATE * 40, dtype=np.float32)
        self.heard = []

    def embed(self, audio):
        self.heard.append(round(len(audio) / TARGET_RATE, 2))
        return np.ones(4, dtype=np.float32) / 2

    def run_teach(self, samples, spans, to=1, overlaps=()):
        from nottee_engine.teach import teach

        full = {k: [{"start": a, "end": b, "embedding": np.zeros(4)} for a, b in v] for k, v in samples.items()}
        spec = {"to": to, "spans": [{"start": a, "end": b} for a, b in spans], "overlaps": list(overlaps)}
        out = teach(self.audio, full, spec, self.embed)
        return {k: [(s["start"], s["end"]) for s in v] for k, v in out.items()}

    def test_the_stretch_leaves_one_speaker_and_joins_the_other(self):
        out = self.run_teach({0: [(0, 10), (20, 25)], 1: [(30, 35)]}, [(4, 6)])
        self.assertEqual(sorted(out[0]), [(0, 4), (6, 10), (20, 25)])
        self.assertEqual(sorted(out[1]), [(4, 6), (30, 35)])

    def test_a_stretch_that_is_nobodys_leaves_every_sample(self):
        from nottee_engine.teach import teach

        samples = {
            0: [{"start": 0.0, "end": 10.0, "embedding": np.zeros(4)}],
            1: [{"start": 4.0, "end": 6.0, "embedding": np.zeros(4)}],
        }
        out = teach(self.audio, samples, {"to": None, "spans": [{"start": 4, "end": 6}]}, self.embed)
        self.assertEqual(
            {k: [(s["start"], s["end"]) for s in v] for k, v in out.items()}, {0: [(0.0, 4.0), (6.0, 10.0)]}
        )

    def test_a_muted_part_has_no_sound_in_an_export_and_the_rest_is_as_it_was(self):
        from nottee_engine import clip

        audio = np.ones(TARGET_RATE * 4, dtype=np.float32)
        out = clip.silence(
            audio, [{"start": 1, "end": 2, "track": "both"}, {"start": 3, "end": 3.5, "track": "mic"}], "system"
        )
        self.assertEqual(len(out), len(audio))
        self.assertEqual(float(np.abs(out[TARGET_RATE : 2 * TARGET_RATE]).max()), 0.0)
        self.assertEqual(float(out[int(3.2 * TARGET_RATE)]), 1.0, "the other track is muted there")
        self.assertEqual(float(audio.min()), 1.0, "the recording is not touched")

    def test_a_short_stretch_teaches_nothing_unless_nothing_is_known(self):
        self.assertEqual(self.run_teach({1: [(30, 35)]}, [(4, 4.8)]), {1: [(30, 35)]})
        self.assertEqual(self.run_teach({0: [(20, 25)]}, [(4, 4.8)])[1], [(4, 4.8)])

    def test_where_two_talk_nothing_is_learned(self):
        self.assertEqual(
            self.run_teach({1: [(30, 35)]}, [(4, 6)], overlaps=[{"start": 4.5, "end": 6}]), {1: [(30, 35)]}
        )

    def test_a_speaker_without_a_sample_left_has_none(self):
        self.assertNotIn(0, self.run_teach({0: [(4, 6)], 1: [(30, 35)]}, [(3.9, 6.1)]))

    def test_the_owners_samples_stay_when_there_are_many(self):
        out = self.run_teach({1: [(i, i + 1.5) for i in range(10, 36)]}, [(2, 4)])
        self.assertEqual(len(out[1]), 16)
        self.assertIn((2, 4), out[1])


class SecondPassTests(unittest.TestCase):
    """Parts without words are heard again (second.py)."""

    def words(self, text, start, each=0.3):
        return [
            {"word": f" {w}", "start": round(start + i * each, 2), "end": round(start + (i + 1) * each, 2)}
            for i, w in enumerate(text.split())
        ]

    def line(self, text, start):
        words = self.words(text, start)
        return {"start": start, "end": words[-1]["end"], "text": text, "words": words}

    def run_second(self, alone, around, hints=""):
        turns = [{"start": 0.0, "end": 10.0, "speaker": 0}]
        lines = [self.line("one two three", 0.2), self.line("eight nine", 8.6)]
        answers = [alone, around]
        audio = np.zeros(TARGET_RATE * 12, dtype=np.float32)
        return second_pass.run(audio, turns, lines, lambda piece: answers.pop(0), hints)

    def test_it_finds_where_somebody_speaks_without_words(self):
        turns = [{"start": 0.0, "end": 4.0, "speaker": 0}, {"start": 6.0, "end": 9.0, "speaker": 1}]
        parts = second_pass.skipped(turns, [self.line("one two", 0.0), self.line("late", 6.2)])
        self.assertEqual(parts, [(0.85, 4.0), (6.75, 9.0)])
        self.assertEqual(second_pass.skipped([], []), [])
        self.assertEqual(second_pass.skipped([{"start": 1.0, "end": 1.5, "speaker": 0}], []), [], "too short")

    def test_two_answers_that_agree_are_added(self):
        # The part is 1.35 to 8.35; heard alone it begins at 1.15, with more around it at 0.
        added, missed = self.run_second(self.words("we ship on Friday", 1.0), self.words("we ship on Friday", 2.1))
        self.assertEqual([(a["text"], a["second"]) for a in added], [("we ship on Friday", True)])
        self.assertEqual(added[0]["start"], 2.15)
        self.assertEqual(missed, [])

    def test_two_answers_that_differ_are_only_suggested(self):
        added, missed = self.run_second(self.words("a different party", 1.0), self.words("make it a tree", 2.1))
        self.assertEqual(added, [])
        self.assertEqual([o["text"] for o in missed[0]["options"]], ["a different party", "make it a tree"])

    def test_a_word_or_two_is_never_added_by_itself(self):
        added, missed = self.run_second(self.words("yes yes", 1.0), self.words("yes yes", 2.1))
        self.assertEqual((added, len(missed[0]["options"])), ([], 1))

    def test_words_beside_the_part_do_not_count(self):
        added, _ = self.run_second(
            self.words("we ship on Friday", 1.0), self.words("one two three we ship on Friday", 0.2, 0.4)
        )
        self.assertEqual(added[0]["text"], "we ship on Friday")

    def test_nothing_heard_is_no_suggestion(self):
        self.assertEqual(self.run_second([], []), ([], []))

    def test_names_are_spelled_like_the_owner_does(self):
        said = "we ask Arjoun tomorrow"
        added, _ = self.run_second(self.words(said, 1.0), self.words(said, 2.1), "Arjun")
        self.assertEqual(added[0]["text"], "we ask Arjun tomorrow")

    def test_the_whole_pipeline_adds_what_was_skipped(self):
        folder = Path(tempfile.mkdtemp(prefix="nottee-second-"))
        tone = (tone_bursts(12, RATE, 91) * 32767).astype(np.int16)
        sf.write(str(folder / "system.flac"), tone, RATE, format="FLAC", subtype="PCM_16")
        hear = pipeline.Transcriber.hear
        try:
            whole = pipeline.process({"dir": str(folder)})
            self.assertGreater(len(whole["segments"]), 1)
            (folder / "skip.test").write_text("1", encoding="utf-8")
            without = pipeline.process({"dir": str(folder)})
            self.assertEqual(len(without["segments"]), len(whole["segments"]) - 1)
            gone = whole["segments"][1]
            mine = [w["word"] for w in self.words("said it again here", 0)]

            def again(self, audio, language, task):
                at = max(0.0, len(audio) / RATE / 2 - 0.4)
                return [{"word": w, "start": at + i * 0.2, "end": at + i * 0.2 + 0.2} for i, w in enumerate(mine)]

            pipeline.Transcriber.hear = again
            second_ = pipeline.process({"dir": str(folder), "secondPass": True})
            back = [s for s in second_["segments"] if s.get("second")]
            self.assertEqual([s["text"] for s in back], ["said it again here"])
            self.assertTrue(gone["start"] - 0.5 <= back[0]["start"] <= gone["end"])
            self.assertIsNotNone(back[0]["cluster"])
        finally:
            pipeline.Transcriber.hear = hear
            shutil.rmtree(folder, ignore_errors=True)


class HeldVoiceTests(unittest.TestCase):
    """Voices of a text that is not shown stay with their people (people.py)."""

    def test_they_are_held_once_matched_and_released(self):
        folder = Path(tempfile.mkdtemp(prefix="nottee-held-"))
        try:
            people = People(folder)
            who = people.create("Held Person")["id"]
            voice = np.eye(4, dtype=np.float32)[:1]
            refs = [{"start": 1.0, "end": 4.0}]
            self.assertEqual(people.hold(who, "m1", "medium-translate", 2, voice, refs), 1)
            self.assertEqual(people.hold(who, "m1", "medium-translate", 2, voice, refs), 0, "not twice")
            self.assertEqual(people.match(voice)["personId"], who)
            # A speaker with the same number in the text that is shown is somebody else's.
            people.remove_samples(who, "m1", 2)
            self.assertEqual([r["cluster"] for r in people.samples(who)], ["medium-translate:2"])
            people.follow_split("m1", [{"meeting": "m2", "start": 0.5, "end": 9.0}])
            self.assertEqual(people.samples(who)[0]["meeting"], "m2")
            people.follow_join("m1", [{"meeting": "m2", "start": 0.5}], {})
            self.assertEqual(len(people.samples(who)), 1, "and it stays when the parts are put together again")
            people.release(who, "m2")
            self.assertEqual(len(people.samples(who)), 1, "another meeting")
            people.release(who, "m1")
            self.assertEqual(people.samples(who), [])
        finally:
            shutil.rmtree(folder, ignore_errors=True)


class CleanTests(unittest.TestCase):
    """The copy without the echo (clean.py)."""

    def voice(self, seconds, seed=5):
        """Bursts of noise with the pauses of speech."""
        rng = np.random.default_rng(seed)
        out = np.zeros(int(seconds * TARGET_RATE), dtype=np.float32)
        at = 0
        while at < len(out) - TARGET_RATE // 2:
            length = int(rng.uniform(0.08, 0.22) * TARGET_RATE)
            burst = rng.normal(0, 0.2, length) * np.hanning(length)
            out[at : at + length] += burst.astype(np.float32)
            at += length + int(rng.uniform(0.1, 0.4) * TARGET_RATE)
        return out

    def room(self, audio, dies=0.5):
        rng = np.random.default_rng(9)
        length = int(dies * TARGET_RATE)
        answer = rng.normal(0, 0.03, length) * np.exp(-6.9 * np.arange(length) / length)
        answer[0] = 1.0
        size = len(audio) + length
        return np.fft.irfft(np.fft.rfft(audio, size) * np.fft.rfft(answer, size), size)[: len(audio)].astype(np.float32)

    def test_a_room_is_taken_out_and_the_length_and_loudness_stay(self):
        dry = self.voice(45)
        wet = self.room(dry)
        result = clean.dry(wet)
        self.assertEqual(len(result), len(wet))
        level = lambda x: np.sqrt(np.mean(x.astype(np.float64) ** 2))  # noqa: E731
        self.assertAlmostEqual(level(result) / level(wet), 1.0, delta=0.2)
        # The pauses, where only the room is heard.
        still = np.convolve(np.abs(dry), np.ones(800), "same") < 1e-6
        self.assertGreater(still.sum(), TARGET_RATE)
        self.assertLess(level(result[still]), 0.35 * level(wet[still]))

    def test_silence_and_very_short_tracks_go_through(self):
        for audio in (np.zeros(TARGET_RATE * 25, np.float32), np.zeros(100, np.float32), np.zeros(0, np.float32)):
            self.assertEqual(len(clean.dry(audio)), len(audio))

    def test_both_copies_are_made_beside_the_recording_which_is_not_touched(self):
        folder = Path(tempfile.mkdtemp(prefix="nottee-clean-"))
        try:
            others = self.voice(30)
            late = int(0.12 * TARGET_RATE)
            mine = np.concatenate([np.zeros(late, np.float32), others[:-late]]) * 0.4
            for name, audio in (("mic", mine), ("system", others)):
                sf.write(str(folder / f"{name}.flac"), audio, TARGET_RATE, format="FLAC", subtype="PCM_16")
            before = {p.name: p.read_bytes() for p in folder.iterdir()}
            result = clean.make({"dir": str(folder)})
            self.assertEqual(result["tracks"], {"mic": "mic.clean.opus", "system": "system.clean.opus"})
            for name, data in before.items():
                self.assertEqual((folder / name).read_bytes(), data, name)
            self.assertEqual(len(list(folder.iterdir())), 4, "nothing half-made is left")
            level = lambda name: np.abs(read_mono16k(folder / name)).mean()  # noqa: E731
            self.assertLess(level("mic.clean.opus"), 0.5 * level("mic.flac"))
        finally:
            shutil.rmtree(folder, ignore_errors=True)

    def test_a_folder_without_a_recording_is_refused(self):
        with self.assertRaises(ValueError):
            clean.make({"dir": tempfile.gettempdir()})


class MemoryRunsOutTests(unittest.TestCase):
    """A transcription goes on after the memory ran out (transcriber.py)."""

    def setUp(self):
        from nottee_engine import transcriber as module

        self.module = module
        self.loads, self.free, self.told = [], [4000], []
        self.fail_at = []  # (how many lines first, what is raised)
        test = self

        class Fake:
            """Whisper that writes one line for every 10 seconds."""

            def __init__(self):
                self.model = types.SimpleNamespace(unload_model=lambda: None)

            def transcribe(self, audio, **options):
                def lines():
                    plan = test.fail_at.pop(0) if test.fail_at else None
                    for n in range(int(len(audio) / TARGET_RATE // 10)):
                        if plan and n == plan[0]:
                            raise plan[1]
                        word = types.SimpleNamespace(start=n * 10 + 1, end=n * 10 + 2, word=" said")
                        yield types.SimpleNamespace(start=n * 10 + 1, end=n * 10 + 10, text=" said", words=[word])

                return lines(), types.SimpleNamespace(language="en", language_probability=0.9)

        def load(whisper):
            if whisper.model is None:
                whisper.device = "cpu" if whisper.on_processor else "cuda"
                test.loads.append(whisper.device)
                whisper.model = Fake()

        def gpu():
            free = self.free.pop(0) if len(self.free) > 1 else self.free[0]
            return {"memoryTotalMib": 8000, "memoryUsedMib": 8000 - free}

        for name, value in (
            ("stub_mode", lambda: False),
            ("query_gpu", gpu),
            ("memory_left_mib", lambda: 9000),
            ("PATIENCE_S", 0.6),
        ):
            patch = mock.patch.object(module, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        patch = mock.patch.object(module.Transcriber, "load", load)
        patch.start()
        self.addCleanup(patch.stop)
        self.whisper = module.Transcriber("medium")
        self.whisper.tell = self.told.append

    def run_minute(self):
        lines, _ = self.whisper.transcribe(np.zeros(TARGET_RATE * 60, np.float32), None, "translate")
        return [line["start"] for line in lines]

    def test_it_goes_on_where_it_stopped(self):
        self.fail_at = [(3, RuntimeError("CUDA failed with error out of memory"))]
        self.free = [100, 100, 4000]
        self.assertEqual(self.run_minute(), [1, 11, 21, 31, 41, 51], "no line twice and none missing")
        self.assertEqual(self.loads, ["cuda", "cuda"])
        self.assertIn("graphics card", self.told[0])
        self.assertEqual(self.whisper.notes, [])

    def test_the_processor_takes_over_when_no_memory_comes_back(self):
        self.fail_at = [(2, RuntimeError("CUDA failed with error out of memory"))]
        self.free = [100]
        self.assertEqual(self.run_minute(), [1, 11, 21, 31, 41, 51])
        self.assertEqual(self.loads, ["cuda", "cpu"])
        self.assertIn("processor", self.whisper.notes[0])

    def test_it_does_not_wait_for_ever(self):
        self.fail_at = [(0, MemoryError())] * 9
        with self.assertRaises(RuntimeError) as caught:
            self.run_minute()
        self.assertIn("not enough free memory", str(caught.exception))
        self.assertEqual(self.loads, ["cuda"] * 4 + ["cpu"])

    def test_another_error_is_not_hidden(self):
        self.fail_at = [(1, RuntimeError("the model is broken"))]
        with self.assertRaisesRegex(RuntimeError, "broken"):
            self.run_minute()


if __name__ == "__main__":
    unittest.main()
