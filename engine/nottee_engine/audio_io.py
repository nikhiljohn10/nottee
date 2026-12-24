"""Audio sources and file helpers.

A source delivers chunks of 16-bit audio with the time they arrived. Two
backends exist: the real one (WASAPI through PyAudioWPatch) and a fake one
that plays WAV files from a folder as if they were devices, used by the tests
(NOTTEE_FAKE_AUDIO=<folder with mic.wav and system.wav>).
"""

from __future__ import annotations

import os
import threading
import time
from collections import deque
from pathlib import Path

import numpy as np

from .common import TARGET_RATE, log


class Source:
    """One input stream. `chunks` receives (clock time, int16 bytes)."""

    def __init__(self, kind: str, name: str, rate: int, channels: int):
        self.name = name
        self.rate = rate
        self.channels = channels
        # Filled by the device's own thread, emptied by the recorder's. A
        # deque gives and takes single items safely between two threads.
        self.chunks: deque[tuple[float, bytes]] = deque()
        self.error: str | None = None

    def start(self) -> None:
        raise NotImplementedError

    def stop(self) -> None:
        raise NotImplementedError

    def alive(self) -> bool:
        return self.error is None

    def take(self) -> list[tuple[float, bytes]]:
        """Chunks that arrived since the last call, oldest first. Each chunk
        is taken out on its own: swapping the whole list for a new one could
        lose a chunk that the device's thread was adding at that moment."""
        taken = []
        chunks = self.chunks
        while True:
            try:
                taken.append(chunks.popleft())
            except IndexError:
                return taken


# --- real devices -----------------------------------------------------------


def default_endpoint(flow: int) -> str:
    """The id Windows gives its default playback device (flow 0) or recording
    device (flow 1) at this moment, "" when there is none or it cannot be
    read. Asked from Windows itself: PortAudio reads its device list once
    and does not see a change of the default while a stream is open.
    Opens no device and changes nothing."""
    import ctypes
    from ctypes import wintypes

    class Guid(ctypes.Structure):
        _fields_ = [("a", wintypes.DWORD), ("b", wintypes.WORD), ("c", wintypes.WORD), ("d", ctypes.c_ubyte * 8)]

    ole = ctypes.windll.ole32
    ole.CLSIDFromString.argtypes = [ctypes.c_wchar_p, ctypes.POINTER(Guid)]
    ole.CoInitializeEx.argtypes = [ctypes.c_void_p, wintypes.DWORD]
    ole.CoInitializeEx.restype = ctypes.c_long
    ole.CoCreateInstance.argtypes = [
        ctypes.POINTER(Guid),
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(Guid),
        ctypes.POINTER(ctypes.c_void_p),
    ]
    ole.CoCreateInstance.restype = ctypes.c_long
    ole.CoTaskMemFree.argtypes = [ctypes.c_void_p]

    def guid(text: str) -> Guid:
        value = Guid()
        ole.CLSIDFromString(text, ctypes.byref(value))
        return value

    def method(obj, index: int, *argtypes):
        table = ctypes.cast(ctypes.cast(obj, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
        return ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, *argtypes)(table[index])

    started = ole.CoInitializeEx(None, 0)  # 0 or 1: this call counts and is undone below
    try:
        enumerator = ctypes.c_void_p()
        # MMDeviceEnumerator and its interface IMMDeviceEnumerator.
        if (
            ole.CoCreateInstance(
                ctypes.byref(guid("{BCDE0395-E52F-467C-8E3D-C4579291692E}")),
                None,
                23,
                ctypes.byref(guid("{A95664D2-9614-4F35-A746-DE8DB63617E6}")),
                ctypes.byref(enumerator),
            )
            != 0
            or not enumerator
        ):
            return ""
        try:
            device = ctypes.c_void_p()
            # GetDefaultAudioEndpoint(flow, role "console").
            found = method(enumerator, 4, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p))(
                enumerator, flow, 0, ctypes.byref(device)
            )
            if found != 0 or not device:
                return ""
            try:
                text = ctypes.c_void_p()
                if method(device, 5, ctypes.POINTER(ctypes.c_void_p))(device, ctypes.byref(text)) != 0 or not text:
                    return ""
                value = ctypes.wstring_at(text.value)
                ole.CoTaskMemFree(text)
                return value
            finally:
                method(device, 2)(device)  # Release
        finally:
            method(enumerator, 2)(enumerator)
    finally:
        if started in (0, 1):
            ole.CoUninitialize()


class WasapiSource(Source):
    def __init__(self, backend: WasapiBackend, kind: str, device: dict):
        super().__init__(kind, str(device["name"]), int(device["defaultSampleRate"]), int(device["maxInputChannels"]))
        self.backend = backend
        self.device = device
        self.stream = None

    def start(self) -> None:
        pyaudio = self.backend.pyaudio

        def callback(in_data, frame_count, time_info, status):
            self.chunks.append((time.perf_counter(), in_data))
            return (in_data, pyaudio.paContinue)

        try:
            self.stream = self.backend.pa.open(
                format=pyaudio.paInt16,
                channels=self.channels,
                rate=self.rate,
                frames_per_buffer=max(256, self.rate // 50),
                input=True,
                input_device_index=int(self.device["index"]),
                stream_callback=callback,
            )
        except Exception as error:
            self.error = f"{type(error).__name__}: {error}"

    def stop(self) -> None:
        if self.stream is None:
            return
        try:
            self.stream.stop_stream()
            self.stream.close()
        except Exception:
            pass
        self.stream = None

    def alive(self) -> bool:
        if self.error or self.stream is None:
            return False
        try:
            return bool(self.stream.is_active())
        except Exception:
            return False


class WasapiBackend:
    """Windows audio. One PyAudio instance; device lists are re-read on demand
    because devices come and go."""

    name = "wasapi"

    def __init__(self):
        import pyaudiowpatch as pyaudio

        self.pyaudio = pyaudio
        self.pa = pyaudio.PyAudio()
        self.lock = threading.Lock()

    def clock(self) -> float:
        return time.perf_counter()

    def refresh(self) -> None:
        """PortAudio caches the device list; a new instance sees new devices.
        Only called while no stream is open."""
        with self.lock:
            try:
                self.pa.terminate()
            except Exception:
                pass
            self.pa = self.pyaudio.PyAudio()

    def default_id(self, kind: str) -> str:
        """What Windows uses by default for this kind right now ("" = unknown)."""
        try:
            return default_endpoint(1 if kind == "mic" else 0)
        except Exception:
            return ""

    def _scan(self) -> dict:
        pa, pyaudio = self.pa, self.pyaudio
        wasapi = pa.get_host_api_info_by_type(pyaudio.paWASAPI)
        devices = [pa.get_device_info_by_index(i) for i in range(pa.get_device_count())]
        mine = [d for d in devices if d["hostApi"] == wasapi["index"]]
        inputs = [d for d in mine if d["maxInputChannels"] > 0 and not d.get("isLoopbackDevice")]
        loopbacks = [d for d in mine if d.get("isLoopbackDevice")]
        default_in = wasapi.get("defaultInputDevice", -1)
        default_out = wasapi.get("defaultOutputDevice", -1)
        mic = next((d for d in inputs if d["index"] == default_in), None)
        loopback = None
        if default_out is not None and default_out >= 0:
            try:
                loopback = pa.get_default_wasapi_loopback()
            except Exception:
                speakers = pa.get_device_info_by_index(default_out)
                loopback = next((d for d in loopbacks if speakers["name"] in d["name"]), None)
        return {"inputs": inputs, "loopbacks": loopbacks, "mic": mic, "loopback": loopback}

    def devices(self) -> dict:
        found = self._scan()

        def row(d, default):
            return {
                "name": d["name"],
                "channels": int(d["maxInputChannels"]),
                "rate": int(d["defaultSampleRate"]),
                "default": bool(default and d["index"] == default["index"]),
            }

        return {
            "mic": [row(d, found["mic"]) for d in found["inputs"]],
            "system": [row(d, found["loopback"]) for d in found["loopbacks"]],
        }

    def open(self, kind: str, wanted: str = "") -> Source | None:
        """The named device, or the Windows default when the name is empty or
        that device is gone. None when there is nothing to record from."""
        found = self._scan()
        pool = found["inputs"] if kind == "mic" else found["loopbacks"]
        device = next((d for d in pool if wanted and d["name"] == wanted), None)
        if device is None:
            device = found["mic"] if kind == "mic" else found["loopback"]
        if device is None:
            return None
        return WasapiSource(self, kind, device)


# --- fake devices for tests -------------------------------------------------


class FileSource(Source):
    """Plays a WAV file as if it were a device. A file that ends behaves like
    a loopback device with nothing playing: no more chunks arrive."""

    def __init__(self, backend: FakeBackend, kind: str, path: Path):
        import soundfile as sf

        info = sf.info(str(path))
        super().__init__(kind, f"Fake {kind} ({path.name})", int(info.samplerate), int(info.channels))
        self.backend = backend
        self.path = path
        self.running = False
        self.thread: threading.Thread | None = None

    def start(self) -> None:
        import soundfile as sf

        self.data, _ = sf.read(str(self.path), dtype="int16", always_2d=True)
        # All fake devices of one recording play from the same moment, like
        # a microphone and a loudspeaker in one room.
        if self.backend.session_start is None:
            self.backend.session_start = self.backend.clock()
        self.started = self.backend.session_start
        self.running = True
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def _run(self) -> None:
        data = self.data
        step = max(1, self.rate // 50)
        started = self.started
        sent = 0
        while self.running and sent < len(data):
            due = int((self.backend.clock() - started) * self.rate)
            while sent + step <= due and sent < len(data):
                block = data[sent : sent + step]
                sent += len(block)
                self.chunks.append((started + sent / self.rate, block.tobytes()))
            time.sleep(0.002)

    def stop(self) -> None:
        self.running = False
        if self.thread:
            self.thread.join(timeout=2)


class FakeBackend:
    """Devices backed by <folder>/mic.wav and <folder>/system.wav. With
    NOTTEE_FAKE_SPEED above 1 the fake clock runs faster, so a long recording
    is tested in a short time."""

    name = "fake"

    def __init__(self, folder: str):
        self.folder = Path(folder)
        self.speed = float(os.environ.get("NOTTEE_FAKE_SPEED") or 1)
        self.origin = time.perf_counter()
        self.session_start: float | None = None

    def clock(self) -> float:
        return (time.perf_counter() - self.origin) * self.speed

    def refresh(self) -> None:
        self.session_start = None

    def devices(self) -> dict:
        out = {"mic": [], "system": []}
        for kind in out:
            path = self.folder / f"{kind}.wav"
            if path.is_file():
                import soundfile as sf

                info = sf.info(str(path))
                out[kind].append(
                    {
                        "name": f"Fake {kind} ({path.name})",
                        "channels": info.channels,
                        "rate": info.samplerate,
                        "default": True,
                    }
                )
        return out

    def default_id(self, kind: str) -> str:
        """The fake default device: the file named in <kind>.default (without
        ".wav"), otherwise <kind>.wav. A test changes the default by writing
        that file."""
        try:
            return (self.folder / f"{kind}.default").read_text(encoding="utf-8").strip() or kind
        except OSError:
            return kind

    def open(self, kind: str, wanted: str = "") -> Source | None:
        path = self.folder / f"{self.default_id(kind)}.wav"
        return FileSource(self, kind, path) if path.is_file() else None


def get_backend():
    fake = os.environ.get("NOTTEE_FAKE_AUDIO")
    if fake:
        return FakeBackend(fake)
    return WasapiBackend()


# --- conversion -------------------------------------------------------------


class MonoResampler:
    """int16 audio at any rate and channel count -> int16 mono at 16 kHz."""

    def __init__(self, rate: int, channels: int):
        self.rate = rate
        self.channels = channels
        self.resampler = None
        if rate != TARGET_RATE:
            import av

            self.av = av
            self.resampler = av.AudioResampler(format="s16", layout="mono", rate=TARGET_RATE)

    def process(self, block: np.ndarray) -> np.ndarray:
        """block: int16, shape (frames, channels). Returns int16 mono."""
        if block.shape[1] > 1:
            mono = block.astype(np.int32).mean(axis=1).astype(np.int16)
        else:
            mono = block[:, 0]
        if self.resampler is None or len(mono) == 0:
            return np.ascontiguousarray(mono)
        frame = self.av.AudioFrame.from_ndarray(np.ascontiguousarray(mono).reshape(1, -1), format="s16", layout="mono")
        frame.sample_rate = self.rate
        out = [f.to_ndarray()[0] for f in self.resampler.resample(frame)]
        return np.concatenate(out) if out else np.zeros(0, dtype=np.int16)

    def flush(self) -> np.ndarray:
        if self.resampler is None:
            return np.zeros(0, dtype=np.int16)
        out = [f.to_ndarray()[0] for f in self.resampler.resample(None)]
        return np.concatenate(out) if out else np.zeros(0, dtype=np.int16)


def read_mono16k(path: Path) -> np.ndarray:
    """A recording as float32 mono at 16 kHz (the recorder already writes
    that format; other files are converted)."""
    import soundfile as sf

    data, rate = sf.read(str(path), dtype="int16", always_2d=True)
    if rate != TARGET_RATE or data.shape[1] != 1:
        converter = MonoResampler(rate, data.shape[1])
        mono = np.concatenate([converter.process(data), converter.flush()])
    else:
        mono = data[:, 0]
    return mono.astype(np.float32) / 32768.0


def track_path(folder: Path, track: str) -> Path | None:
    """The audio file of a track, whichever format retention left it in."""
    for ext in ("flac", "opus"):
        path = folder / f"{track}.{ext}"
        if path.is_file():
            return path
    return None


def compress_track(folder: Path, track: str) -> dict | None:
    """FLAC -> Opus in an Ogg file (about a seventh of the size, plays in the
    browser). The FLAC file is removed only after the Opus file has been read
    back and has the same length."""
    import soundfile as sf

    source = folder / f"{track}.flac"
    target = folder / f"{track}.opus"
    if not source.is_file():
        return None
    data, rate = sf.read(str(source), dtype="int16", always_2d=True)
    tmp = folder / f"{track}.opus.tmp"
    sf.write(str(tmp), data, rate, format="OGG", subtype="OPUS")
    check = sf.info(str(tmp))
    if abs(check.frames / check.samplerate - len(data) / rate) > 0.5:
        tmp.unlink(missing_ok=True)
        raise RuntimeError(f"compressed {track} track has a different length; the lossless file was kept")
    os.replace(tmp, target)
    before = source.stat().st_size
    source.unlink()
    log(f"compressed {track}: {before} -> {target.stat().st_size} bytes")
    return {"track": track, "before": before, "after": target.stat().st_size}
