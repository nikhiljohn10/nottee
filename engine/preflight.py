"""nottee pre-flight (v2, Phase 1).

Run through engine\\preflight.cmd on the target Windows PC. It checks the three
things v2 depends on and writes the results to engine\\preflight-report.md:

  1. Audio capture: the default microphone and the default output (WASAPI
     loopback) recorded at the same time as two separate tracks.
  2. Whisper medium on the GPU through faster-whisper / CTranslate2, with the
     compute types int8 and float32.
  3. The sherpa-onnx speaker embedding and speaker splitting models on the CPU.

The engine setup (engine\\setup.cmd, also when the window starts it) uses its
checks and its model download. It writes only into the pre-flight's output
folder and the models folder.

The GPU and speaker steps run in child processes (the same file with --stage)
because a missing CUDA library ends the process instead of raising an error.
The parent then still has a report to write.
"""

from __future__ import annotations

import argparse
import contextlib
import datetime
import hashlib
import io
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import sysconfig
import tarfile
import threading
import time
import traceback
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

ENGINE_DIR = Path(__file__).resolve().parent
ROOT_DIR = ENGINE_DIR.parent


def _home_dir() -> Path:
    # An installed copy keeps the data folder elsewhere: the installer leaves
    # its place in "nottee.home" (see nottee_engine/common.py).
    # The edition from the Microsoft Store names the folder in a variable.
    given = os.environ.get("NOTTEE_USER_HOME", "")
    if re.match(r"^([A-Za-z]:[\\/]|\\\\[^\\/?.][^\\/]*\\[^\\/])", given):
        return Path(os.path.abspath(given))
    try:
        text = (ROOT_DIR / "nottee.home").read_bytes().decode("utf-8-sig")
    except (OSError, UnicodeDecodeError):
        return ROOT_DIR
    # The same rule as home() in server/config.js: the first line that is not
    # empty, and only a full path with a drive letter or a network path.
    # Lines end at a line feed; only spaces, tabs and carriage returns are cut
    # from their ends; a control character anywhere makes it unusable.
    line = next((one.strip(" \t\r") for one in text.split("\n") if one.strip(" \t\r")), "")
    full = (
        re.match(r"^([A-Za-z]:[\\/]|\\\\[^\\/?.][^\\/]*\\[^\\/])", line)
        if os.name == "nt"
        else Path(line).is_absolute()
    )
    if line and full and not re.search(r"[\x00-\x1f]", line):
        return Path(os.path.abspath(line))
    return ROOT_DIR


# The same rule as models_dir() in nottee_engine/common.py: NOTTEE_MODELS_DIR
# wins, otherwise data\models in the home folder.
MODELS_DIR = Path(os.environ.get("NOTTEE_MODELS_DIR") or _home_dir() / "data" / "models")
# What the pre-flight writes goes next to the environment: this folder, or
# the user's own profile when the program folder is not writable (setup.cmd
# and preflight.cmd work that out and pass it on).
STATE_DIR = Path(os.environ.get("NOTTEE_ENGINE_STATE") or ENGINE_DIR)
OUT_DIR = STATE_DIR / "preflight-out"
REPORT_PATH = STATE_DIR / "preflight-report.md"

RECORD_SECONDS = 30

# CUDA 12.9 needs this driver or newer (NVIDIA CUDA release notes).
MIN_DRIVER = (576, 2)

# Models. Sizes and checksums were read from Hugging Face and GitHub on
# 20 December 2026. The Whisper revision is pinned so the size cannot change.
WHISPER = {
    "name": "Whisper medium, multilingual (Systran/faster-whisper-medium)",
    "repo": "Systran/faster-whisper-medium",
    "revision": "08e178d48790749d25932bbc082711ddcfdfbc4f",
    "dir": MODELS_DIR / "faster-whisper-medium",
    "files": ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"],
    "size": 1_530_571_735,
    "model_bin_size": 1_527_906_378,
    "model_bin_sha256": "9b45e1009dcc4ab601eff815b61d80e60ce3fd8c74c1a14f4a282258286b51ae",
    "small_sha256": {
        "config.json": "3622a2ddc41ec0e0fd4e68c13c6830f03b90c38d89aaad184de02c8c642cf807",
        "tokenizer.json": "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab",
        "vocabulary.txt": "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913",
    },
}
# Larger ones, only when the owner chooses them in the Models window. Sizes and
# checksums were read from Hugging Face on 30 December 2026.
MORE_WHISPER = {
    "large-v2": {
        "name": "Whisper large-v2, multilingual (Systran/faster-whisper-large-v2)",
        "repo": "Systran/faster-whisper-large-v2",
        "revision": "f0fe81560cb8b68660e564f55dd99207059c092e",
        "dir": MODELS_DIR / "faster-whisper-large-v2",
        "files": ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"],
        "size": 3_089_578_858,
        "model_bin_size": 3_086_912_962,
        "model_bin_sha256": "bf2a9746382e1aa7ffff6b3a0d137ed9edbd9670c3b87e5d35f5e85e70d0333a",
        "small_sha256": {
            "config.json": "d86b7a7664a12559d644aa210a32ce9a7e03913e794b7ea4fb7182de69e273a7",
            "tokenizer.json": "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab",
            "vocabulary.txt": "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913",
        },
    },
    "large-v3": {
        "name": "Whisper large-v3, multilingual (Systran/faster-whisper-large-v3)",
        "repo": "Systran/faster-whisper-large-v3",
        "revision": "edaa852ec7e145841d8ffdb056a99866b5f0a478",
        "dir": MODELS_DIR / "faster-whisper-large-v3",
        "files": ["config.json", "model.bin", "preprocessor_config.json", "tokenizer.json", "vocabulary.json"],
        "size": 3_090_835_702,
        "model_bin_size": 3_087_284_237,
        "model_bin_sha256": "69f74147e3334731bc3a76048724833325d2ec74642fb52620eda87352e3d4f1",
        "small_sha256": {
            "config.json": "a9306624f5ec14270a014b647e5c316b6e03a662c369758d1b90697a7b0655b9",
            "preprocessor_config.json": "7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711",
            "tokenizer.json": "6d8cbd7cd0d8d5815e478dac67b85a26bbe77c1f5e0c6d76d1ce2abc0e5f21ca",
            "vocabulary.json": "c69260f2ab26d659b7c398f9a2b2b48ed0df16c3b47d7326782fd9cba71690c1",
        },
    },
}
# Lies in a model's folder from the start of its download until its checksum was
# right. server/models.js does not take a model for there while it exists.
UNFINISHED = "download.unfinished"
HUGGING_FACE = "https://huggingface.co/"
MODEL_CONNECTIONS = 8
SEGMENTATION = {
    "name": "Speaker splitting (sherpa-onnx-pyannote-segmentation-3-0)",
    "url": "https://github.com/k2-fsa/sherpa-onnx/releases/download/"
    "speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2",
    "member": "sherpa-onnx-pyannote-segmentation-3-0/model.onnx",
    "path": MODELS_DIR / "speaker" / "pyannote-segmentation-3-0.onnx",
    "size": 6_958_444,
    # GitHub publishes no checksum for this file. This one was computed on
    # 25 December 2026 from a download whose model was the same, byte for
    # byte, as the one this project had used since 20 December.
    "sha256": "24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488",
}
EMBEDDING = {
    "name": "Voice embedding (wespeaker_en_voxceleb_resnet34_LM)",
    "url": "https://github.com/k2-fsa/sherpa-onnx/releases/download/"
    "speaker-recongition-models/wespeaker_en_voxceleb_resnet34_LM.onnx",
    "path": MODELS_DIR / "speaker" / "wespeaker_en_voxceleb_resnet34_LM.onnx",
    "size": 26_530_589,
    "sha256": "ce2c5db3fb2c438f1d58de35577c951bc27ea0d41ef74968de4a480a1a59e39b",
}

PACKAGES = [
    "faster-whisper",
    "ctranslate2",
    "sherpa-onnx",
    "PyAudioWPatch",
    "soundfile",
    "numpy",
    "huggingface_hub",
    "onnxruntime",
    "tokenizers",
    "av",
    "nvidia-cublas-cu12",
    "nvidia-cudnn-cu12",
    "nvidia-cuda-nvrtc-cu12",
]

# A track whose loudest sample is below this is treated as silent.
SILENT_PEAK_DB = -60.0
QUIET_PEAK_DB = -40.0


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------


def setup_console() -> None:
    """Device names and transcripts can hold characters the console cannot
    show. Replace them on screen instead of stopping; the report file is
    UTF-8 and keeps the exact text."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="replace")
        except (AttributeError, ValueError):
            pass


def say(text: str = "") -> None:
    print(text, flush=True)


def human_size(n: float) -> str:
    if n >= 1e9:
        return f"{n / 1e9:.2f} GB"
    if n >= 1e6:
        return f"{n / 1e6:.0f} MB"
    return f"{n / 1e3:.0f} kB"


def db(value: float) -> float:
    """Amplitude (1.0 = full scale) to decibels relative to full scale."""
    import math

    return 20.0 * math.log10(value) if value > 0 else float("-inf")


def fmt_db(value: float) -> str:
    return "no signal" if value == float("-inf") else f"{value:.1f} dBFS"


def ask_yes_no(question: str, default: str = "") -> str:
    """Returns "yes", "no" or "no answer"."""
    suffix = {"y": " [Y/n] ", "n": " [y/N] "}.get(default, " [y/n] ")
    while True:
        try:
            answer = input(question + suffix).strip().lower()
        except EOFError:
            return "no answer"
        if not answer and default:
            return "yes" if default == "y" else "no"
        if answer in ("y", "yes"):
            return "yes"
        if answer in ("n", "no"):
            return "no"
        say("Please type y or n.")


class Report:
    """Collects the Markdown report. Saved after every step, so a crash in a
    later step still leaves the earlier results on disk."""

    def __init__(self, path: Path):
        self.path = path
        self.lines: list[str] = []

    def add(self, text: str = "") -> None:
        self.lines.append(text)

    def heading(self, text: str) -> None:
        self.lines += ["", f"## {text}", ""]

    def table(self, headers: list[str], rows: list[list]) -> None:
        def cell(value) -> str:
            return str(value).replace("|", "/").replace("\n", " ")

        self.lines.append("| " + " | ".join(headers) + " |")
        self.lines.append("| " + " | ".join("---" for _ in headers) + " |")
        for row in rows:
            self.lines.append("| " + " | ".join(cell(v) for v in row) + " |")
        self.lines.append("")

    def code(self, text: str) -> None:
        self.lines += ["```", text.rstrip().replace("```", "'''"), "```", ""]

    def render(self, summary: list[list] | None = None) -> str:
        head = [
            "# nottee pre-flight report",
            "",
            f"Written {datetime.datetime.now().strftime('%d %B %Y, %H:%M')} by `engine/preflight.py`.",
            "",
        ]
        if summary:
            head += ["## Summary", ""]
            tmp = Report(self.path)
            tmp.table(["Check", "Result", "Detail"], summary)
            head += tmp.lines
        return "\n".join(head + self.lines) + "\n"

    def save(self, summary: list[list] | None = None) -> None:
        self.path.write_text(self.render(summary), encoding="utf-8", newline="\n")


# ---------------------------------------------------------------------------
# GPU driver and memory (through nvidia-smi, which ships with the driver)
# ---------------------------------------------------------------------------


def find_nvidia_smi() -> str | None:
    found = shutil.which("nvidia-smi")
    if found:
        return found
    fallback = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "nvidia-smi.exe"
    return str(fallback) if fallback.exists() else None


def query_gpu() -> dict | None:
    """Name, driver version and memory of the first GPU, or None."""
    if os.environ.get("NOTTEE_NO_GPU") == "1":  # for tests: a PC without a card
        return None
    exe = find_nvidia_smi()
    if not exe:
        return None
    try:
        out = subprocess.run(
            [exe, "--query-gpu=name,driver_version,memory.total,memory.used", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            timeout=20,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if out.returncode != 0 or not out.stdout.strip():
        return None
    parts = [p.strip() for p in out.stdout.strip().splitlines()[0].split(",")]
    if len(parts) < 4:
        return None
    try:
        return {
            "name": parts[0],
            "driver": parts[1],
            "memory_total_mib": int(float(parts[2])),
            "memory_used_mib": int(float(parts[3])),
        }
    except ValueError:
        return None


def gpu_memory_used() -> int | None:
    info = query_gpu()
    return info["memory_used_mib"] if info else None


def parse_version(text: str) -> tuple[int, ...]:
    parts = []
    for piece in text.strip().split("."):
        digits = "".join(ch for ch in piece if ch.isdigit())
        parts.append(int(digits) if digits else 0)
    return tuple(parts)


class GpuMemoryWatcher(threading.Thread):
    """Samples the GPU memory in use and remembers the highest value."""

    def __init__(self, interval: float = 0.3):
        super().__init__(daemon=True)
        self.interval = interval
        self.peak: int | None = None
        self._stop_event = threading.Event()

    def run(self) -> None:
        while not self._stop_event.is_set():
            used = gpu_memory_used()
            if used is not None and (self.peak is None or used > self.peak):
                self.peak = used
            self._stop_event.wait(self.interval)

    def stop(self) -> None:
        self._stop_event.set()


def check_driver() -> int:
    """Used by setup.cmd. Exit code 3 means: set the engine up without the
    NVIDIA packages; Whisper then runs on the processor."""
    info = query_gpu()
    if not info:
        say("      No NVIDIA driver was found (nvidia-smi did not answer).")
        say("      If this PC has an NVIDIA card, install its newest driver from")
        say("      https://www.nvidia.com/drivers (for a GTX 1080 Ti the 580 series),")
        say("      restart Windows and run this setup again. It then becomes much faster.")
        return 3
    say(f"      GPU: {info['name']}, driver {info['driver']}, {info['memory_total_mib']} MiB")
    if parse_version(info["driver"])[:2] < MIN_DRIVER:
        say(
            f"      WARNING: driver {info['driver']} is older than {MIN_DRIVER[0]}.{MIN_DRIVER[1]:02d}, "
            "which CUDA 12.9 asks for."
        )
        say("      Setup continues, but update the driver if Whisper fails to load in the pre-flight.")
    return 0


# ---------------------------------------------------------------------------
# NVIDIA libraries installed as pip wheels
# ---------------------------------------------------------------------------


def nvidia_dll_dirs() -> list[Path]:
    base = Path(sysconfig.get_paths()["purelib"]) / "nvidia"
    if not base.is_dir():
        return []
    return sorted({f.parent for f in base.rglob("*.dll")})


def add_nvidia_dll_dirs() -> list[Path]:
    """The cuBLAS and cuDNN wheels put their DLLs inside site-packages, where
    Windows does not look. Add those folders before CTranslate2 is imported."""
    dirs = nvidia_dll_dirs()
    for d in dirs:
        try:
            os.add_dll_directory(str(d))
        except (OSError, AttributeError):
            pass
    if dirs:
        os.environ["PATH"] = os.pathsep.join(str(d) for d in dirs) + os.pathsep + os.environ.get("PATH", "")
    return dirs


def package_versions() -> list[list[str]]:
    from importlib import metadata

    rows = []
    for name in PACKAGES:
        try:
            rows.append([name, metadata.version(name)])
        except metadata.PackageNotFoundError:
            rows.append([name, "NOT INSTALLED"])
    return rows


def check_install() -> int:
    """Used by setup.cmd: can every package be imported, are the DLLs there?
    Does not touch the GPU or any audio device."""
    failed = False
    for module in (
        "numpy",
        "soundfile",
        "pyaudiowpatch",
        "sherpa_onnx",
        "huggingface_hub",
        "ctranslate2",
        "faster_whisper",
    ):
        try:
            if module == "ctranslate2":
                add_nvidia_dll_dirs()
            __import__(module)
            say(f"      ok       {module}")
        except Exception as error:  # an ImportError, or an OSError for a missing DLL
            failed = True
            say(f"      FAILED   {module}: {type(error).__name__}: {error}")
    if query_gpu() is None:
        say("      left out cuBLAS and cuDNN: no NVIDIA graphics card")
        return 1 if failed else 0
    names = {f.name.lower() for d in nvidia_dll_dirs() for f in d.glob("*.dll")}
    for label, wanted in (("cuBLAS (CUDA 12)", "cublas64_12.dll"), ("cuDNN 9", "cudnn64_9.dll")):
        if wanted in names:
            say(f"      ok       {label}: {wanted}")
        else:
            failed = True
            say(f"      FAILED   {label}: {wanted} was not found in the environment")
    return 1 if failed else 0


# ---------------------------------------------------------------------------
# Audio: pure functions (tested by --self-test, no hardware needed)
# ---------------------------------------------------------------------------


def assemble_track(chunks, t0: float, rate: int, channels: int, total_frames: int):
    """Place captured chunks on a common timeline.

    chunks: list of (arrival time from time.perf_counter(), bytes of int16).
    A WASAPI loopback device delivers nothing while nothing is playing, so the
    chunks alone would be shorter than the recording. Each chunk is therefore
    placed by its arrival time, and missing stretches stay zero (silence).
    Returns (int16 array of shape (total_frames, channels), statistics).
    """
    import numpy as np

    out = np.zeros((total_frames, channels), dtype=np.int16)
    tolerance = int(rate * 0.1)
    pos = 0
    captured = 0
    lead_in = 0
    gap_frames = 0
    gap_count = 0
    first = True
    for arrived, data in chunks:
        block = np.frombuffer(data, dtype=np.int16)
        n = len(block) // channels
        if n == 0:
            continue
        block = block[: n * channels].reshape(n, channels)
        start_by_clock = max(0, int(round((arrived - t0) * rate)) - n)
        if first:
            if start_by_clock > pos:
                lead_in = start_by_clock - pos
                pos = start_by_clock
            first = False
        elif start_by_clock - pos > tolerance:
            gap_frames += start_by_clock - pos
            gap_count += 1
            pos = start_by_clock
        if pos >= total_frames:
            break
        take = min(n, total_frames - pos)
        out[pos : pos + take] = block[:take]
        pos += take
        captured += take
    stats = {
        "chunks": len(chunks),
        "captured_s": round(captured / rate, 2),
        "lead_in_s": round(lead_in / rate, 3),
        "gaps": gap_count,
        "gaps_s": round(gap_frames / rate, 2),
        "missing_at_end_s": round(max(0, total_frames - pos) / rate, 2),
    }
    return out, stats


def to_mono_float(data):
    import numpy as np

    arr = np.asarray(data)
    if arr.dtype == np.int16:
        arr = arr.astype(np.float32) / 32768.0
    else:
        arr = arr.astype(np.float32)
    if arr.ndim == 2:
        arr = arr.mean(axis=1)
    return arr


def level_stats(mono, rate: int) -> dict:
    """Peak and average level of a mono float track, and how much of it is
    above the noise floor."""
    import numpy as np

    if len(mono) == 0:
        return {"peak_db": float("-inf"), "rms_db": float("-inf"), "active_pct": 0.0, "verdict": "no data"}
    peak = float(np.max(np.abs(mono)))
    rms = float(np.sqrt(np.mean(np.square(mono, dtype=np.float64))))
    window = max(1, int(rate * 0.05))
    usable = (len(mono) // window) * window
    active = 0.0
    if usable:
        blocks = mono[:usable].reshape(-1, window).astype(np.float64)
        block_rms = np.sqrt(np.mean(np.square(blocks), axis=1))
        active = float(np.mean(block_rms > 10 ** (-50 / 20))) * 100.0
    peak_db = db(peak)
    if peak_db < SILENT_PEAK_DB:
        verdict = "silent"
    elif peak_db < QUIET_PEAK_DB:
        verdict = "very quiet"
    else:
        verdict = "ok"
    return {"peak_db": peak_db, "rms_db": db(rms), "active_pct": round(active, 1), "verdict": verdict}


def envelope(mono, rate: int, bins_per_second: int = 200):
    import numpy as np

    step = max(1, rate // bins_per_second)
    usable = (len(mono) // step) * step
    if usable == 0:
        return np.zeros(0, dtype=np.float64)
    return np.abs(mono[:usable]).reshape(-1, step).mean(axis=1).astype(np.float64)


def estimate_echo(mic_mono, mic_rate: int, system_mono, system_rate: int, max_lag_s: float = 0.5) -> dict:
    """Does the microphone track contain the system track, and how far apart?

    Compares the loudness curves of both tracks. With loudspeakers the
    microphone hears the system audio, which gives a clear match and the time
    offset between the tracks. With headphones there is no match and the
    offset cannot be measured this way.
    """
    import numpy as np

    bins = 200
    a = envelope(mic_mono, mic_rate, bins)
    b = envelope(system_mono, system_rate, bins)
    n = min(len(a), len(b))
    if n < bins * 2:
        return {"measured": False, "reason": "recording too short"}
    a = a[:n] - a[:n].mean()
    b = b[:n] - b[:n].mean()
    if not a.any() or not b.any():
        return {"measured": False, "reason": "one track has no signal"}
    max_lag = int(max_lag_s * bins)
    best_corr, best_lag = -1.0, 0
    for lag in range(-max_lag, max_lag + 1):
        # positive lag: the microphone hears the sound later than the system track has it
        if lag >= 0:
            x, y = a[lag:], b[: n - lag]
        else:
            x, y = a[: n + lag], b[-lag:]
        denom = float(np.sqrt(np.dot(x, x) * np.dot(y, y)))
        if denom == 0.0:
            continue
        corr = float(np.dot(x, y) / denom)
        if corr > best_corr:
            best_corr, best_lag = corr, lag
    return {
        "measured": True,
        "correlation": round(best_corr, 2),
        "offset_ms": round(best_lag * 1000.0 / bins),
        "echo": best_corr >= 0.35,
    }


# ---------------------------------------------------------------------------
# Audio: devices, recording, playback (needs the real hardware)
# ---------------------------------------------------------------------------


class Capture:
    """One input stream. The callback only stores what arrives."""

    def __init__(self, label: str, device: dict):
        self.label = label
        self.device = device
        self.rate = int(device["defaultSampleRate"])
        self.channels = int(device["maxInputChannels"])
        self.chunks: list[tuple[float, bytes]] = []
        self.status_events = 0
        self.stream = None
        self.error: str | None = None

    def open(self, pa, pyaudio) -> None:
        def callback(in_data, frame_count, time_info, status):
            self.chunks.append((time.perf_counter(), in_data))
            if status:
                self.status_events += 1
            return (in_data, pyaudio.paContinue)

        try:
            self.stream = pa.open(
                format=pyaudio.paInt16,
                channels=self.channels,
                rate=self.rate,
                frames_per_buffer=max(256, self.rate // 50),
                input=True,
                input_device_index=int(self.device["index"]),
                stream_callback=callback,
                start=False,
            )
        except Exception as error:
            self.error = f"{type(error).__name__}: {error}"

    def close(self) -> None:
        if self.stream is None:
            return
        try:
            self.stream.stop_stream()
            self.stream.close()
        except Exception:
            pass


def list_devices(pa, pyaudio) -> dict:
    wasapi = pa.get_host_api_info_by_type(pyaudio.paWASAPI)
    devices = [pa.get_device_info_by_index(i) for i in range(pa.get_device_count())]
    wasapi_devices = [d for d in devices if d["hostApi"] == wasapi["index"]]
    inputs = [d for d in wasapi_devices if d["maxInputChannels"] > 0 and not d.get("isLoopbackDevice")]
    outputs = [d for d in wasapi_devices if d["maxOutputChannels"] > 0]
    loopbacks = [d for d in wasapi_devices if d.get("isLoopbackDevice")]

    default_in = wasapi.get("defaultInputDevice", -1)
    default_out = wasapi.get("defaultOutputDevice", -1)
    mic = pa.get_device_info_by_index(default_in) if default_in is not None and default_in >= 0 else None
    speakers = pa.get_device_info_by_index(default_out) if default_out is not None and default_out >= 0 else None

    loopback = None
    loopback_error = None
    if speakers is None:
        loopback_error = "Windows reports no default output device"
    else:
        try:
            loopback = pa.get_default_wasapi_loopback()
        except Exception as error:
            # Fall back to matching by name, as the PyAudioWPatch example does.
            loopback = next((d for d in loopbacks if speakers["name"] in d["name"]), None)
            if loopback is None:
                loopback_error = f"no loopback device for '{speakers['name']}' ({type(error).__name__}: {error})"
    return {
        "inputs": inputs,
        "outputs": outputs,
        "loopbacks": loopbacks,
        "mic": mic,
        "speakers": speakers,
        "loopback": loopback,
        "loopback_error": loopback_error,
    }


def device_rows(devices: list[dict], default_index, channel_key: str) -> list[list]:
    rows = []
    for d in devices:
        rows.append(
            [
                d["index"],
                d["name"],
                d[channel_key],
                f"{int(d['defaultSampleRate'])} Hz",
                "default" if default_index is not None and d["index"] == default_index else "",
            ]
        )
    return rows


def print_rows(title: str, rows: list[list]) -> None:
    say(title)
    if not rows:
        say("    (none)")
    for row in rows:
        mark = "  <-- default" if row[4] else ""
        say(f"    [{row[0]:>3}] {row[1]}  ({row[2]} ch, {row[3]}){mark}")
    say()


def meter(peak: float, width: int = 20) -> str:
    level = db(peak)
    filled = 0 if level == float("-inf") else int(max(0.0, min(1.0, (level + 60.0) / 60.0)) * width)
    return "[" + "#" * filled + "." * (width - filled) + "]"


def recent_peak(capture: Capture, start_index: int) -> tuple[float, int]:
    import numpy as np

    chunks = capture.chunks
    end = len(chunks)
    peak = 0
    for _, data in chunks[start_index:end]:
        block = np.frombuffer(data, dtype=np.int16)
        if len(block):
            peak = max(peak, int(np.max(np.abs(block.astype(np.int32)))))
    return peak / 32768.0, end


def play_track(pa, pyaudio, data, rate: int) -> str | None:
    """Plays through the default Windows output. Returns an error text or None."""
    if data.shape[1] > 2:
        data = data[:, :2]  # front left and right of a surround device
    try:
        stream = pa.open(format=pyaudio.paInt16, channels=int(data.shape[1]), rate=rate, output=True)
    except Exception as error:
        return f"{type(error).__name__}: {error}"
    try:
        step = max(1, rate // 10)
        for start in range(0, len(data), step):
            stream.write(data[start : start + step].tobytes())
    except Exception as error:
        return f"{type(error).__name__}: {error}"
    finally:
        try:
            stream.stop_stream()
            stream.close()
        except Exception:
            pass
    return None


def stage_audio(report: Report, seconds: int, playback: bool, use_mic: bool = True) -> dict:
    """Lists devices, records both sources at once, checks the levels, plays
    both tracks back and asks whether each was audible."""
    import numpy as np
    import pyaudiowpatch as pyaudio
    import soundfile as sf

    result: dict = {"ran": True, "tracks": {}}
    report.heading("Audio devices")
    pa = pyaudio.PyAudio()
    try:
        try:
            found = list_devices(pa, pyaudio)
        except OSError as error:
            result["error"] = f"WASAPI is not available: {error}"
            report.add(f"**PROBLEM:** {result['error']}")
            say(f"PROBLEM: {result['error']}")
            return result

        mic, speakers, loopback = found["mic"], found["speakers"], found["loopback"]
        in_rows = device_rows(found["inputs"], mic["index"] if mic else None, "maxInputChannels")
        out_rows = device_rows(found["outputs"], speakers["index"] if speakers else None, "maxOutputChannels")
        loop_rows = device_rows(found["loopbacks"], loopback["index"] if loopback else None, "maxInputChannels")
        print_rows("Input devices (microphones):", in_rows)
        print_rows("Output devices:", out_rows)
        print_rows("Loopback devices (what an output device plays, as an input):", loop_rows)
        headers = ["Index", "Name", "Channels", "Sample rate", ""]
        report.add("Windows audio (WASAPI) devices as PyAudioWPatch sees them.")
        report.add()
        report.add("Input devices:")
        report.add()
        report.table(headers, in_rows)
        report.add("Output devices:")
        report.add()
        report.table(headers, out_rows)
        report.add("Loopback devices:")
        report.add()
        report.table(headers, loop_rows)

        report.heading("Test recording")
        problems = []
        if not use_mic:
            mic = None
            say("The microphone is not recorded (--no-mic).")
            report.add("The microphone was not recorded (`--no-mic`).")
            report.add()
        elif mic is None:
            problems.append("Windows reports no default microphone.")
        if loopback is None:
            problems.append(f"No loopback device for the default output: {found['loopback_error']}.")
        for problem in problems:
            say(f"PROBLEM: {problem}")
            report.add(f"**PROBLEM:** {problem}")
        if mic is None and loopback is None:
            result["error"] = "no source to record from"
            return result

        say("-" * 70)
        say(f"Test recording: {seconds} seconds from both sources at the same time.")
        say("  1. Start something that plays speech on this PC, for example a video")
        say("     or a podcast in a language you use in meetings. Keep it playing.")
        say("  2. Press Enter here.")
        say(f"  3. Talk into your microphone, on and off, for the {seconds} seconds.")
        say("     To test mixed speech, use English and Malayalam: in what you play,")
        say("     in what you say, or both.")
        say("-" * 70)
        try:
            input("Press Enter to start recording ... ")
        except EOFError:
            pass

        captures = {}
        if mic is not None:
            captures["mic"] = Capture("mic", mic)
        if loopback is not None:
            captures["system"] = Capture("system", loopback)
        for capture in captures.values():
            capture.open(pa, pyaudio)

        t0 = time.perf_counter()
        for capture in captures.values():
            if capture.stream is not None:
                try:
                    capture.stream.start_stream()
                except Exception as error:
                    capture.error = f"{type(error).__name__}: {error}"
        seen = dict.fromkeys(captures, 0)
        while True:
            elapsed = time.perf_counter() - t0
            if elapsed >= seconds:
                break
            parts = []
            for name, capture in captures.items():
                if capture.error:
                    parts.append(f"{name:<6} FAILED")
                    continue
                peak, seen[name] = recent_peak(capture, seen[name])
                parts.append(f"{name:<6} {meter(peak)}")
            sys.stdout.write("\r  " + "   ".join(parts) + f"   {seconds - elapsed:4.0f} s left ")
            sys.stdout.flush()
            time.sleep(0.2)
        # Give the last buffers time to arrive, then stop.
        time.sleep(0.15)
        for capture in captures.values():
            capture.close()
        sys.stdout.write("\r" + " " * 78 + "\r")
        say("Recording finished.")
        say()

        OUT_DIR.mkdir(parents=True, exist_ok=True)
        audio = {}
        rows = []
        for name in ("mic", "system"):
            capture = captures.get(name)
            track: dict = {"present": False}
            result["tracks"][name] = track
            if capture is None:
                track["verdict"] = "skipped (--no-mic)" if name == "mic" and not use_mic else "no device"
                rows.append([name, "-", track["verdict"], "-", "-", "-", "-"])
                continue
            track["device"] = capture.device["name"]
            track["format"] = f"{capture.rate} Hz, {capture.channels} ch"
            if capture.error:
                track["verdict"] = "failed to open"
                track["error"] = capture.error
                rows.append([name, capture.device["name"], "FAILED TO OPEN", "-", "-", "-", capture.error])
                continue
            data, stats = assemble_track(capture.chunks, t0, capture.rate, capture.channels, seconds * capture.rate)
            levels = level_stats(to_mono_float(data), capture.rate)
            if stats["chunks"] == 0:
                levels["verdict"] = "no data"
            track.update(stats)
            track.update(levels)
            track["status_events"] = capture.status_events
            path = OUT_DIR / f"{name}.wav"
            sf.write(str(path), data, capture.rate, subtype="PCM_16")
            track["present"] = True
            track["file"] = str(path)
            audio[name] = (data, capture.rate)
            rows.append(
                [
                    name,
                    capture.device["name"],
                    levels["verdict"].upper(),
                    fmt_db(levels["peak_db"]),
                    fmt_db(levels["rms_db"]),
                    f"{levels['active_pct']} %",
                    f"{stats['captured_s']} s captured, {stats['gaps']} gaps ({stats['gaps_s']} s), "
                    f"{capture.rate} Hz, {capture.channels} ch",
                ]
            )
        report.add(f"Length asked for: {seconds} seconds. Files: `mic.wav` and `system.wav` in `{OUT_DIR}`.")
        report.add()
        report.table(["Track", "Device", "Level check", "Peak", "Average", "Time above noise", "Capture"], rows)

        for name, track in result["tracks"].items():
            verdict = track.get("verdict")
            if verdict == "ok":
                say(f"  {name:<6} ok          peak {fmt_db(track['peak_db'])}")
                continue
            if verdict == "no data":
                text = f"The {name} source delivered no audio at all."
                if name == "system":
                    text += (
                        " A loopback device delivers nothing while nothing is playing: "
                        "was something playing on the default output device?"
                    )
            elif verdict == "silent":
                text = f"The {name} track is SILENT (peak {fmt_db(track['peak_db'])})."
                if name == "mic":
                    text += (
                        " Check that the right microphone is the Windows default, that it is not muted, "
                        "and Settings > Privacy > Microphone > 'Allow desktop apps to access your microphone'."
                    )
                else:
                    text += " Check that the sound was playing on the default output device."
            elif verdict == "very quiet":
                text = f"The {name} track is very quiet (peak {fmt_db(track['peak_db'])})."
            elif verdict == "failed to open":
                text = f"The {name} source could not be opened: {track.get('error')}"
            elif str(verdict).startswith("skipped"):
                continue
            else:
                text = f"The {name} source has no device."
            say(f"  WARNING: {text}")
            report.add(f"**WARNING:** {text}")
            report.add()

        # Lossless round trip, because Phase 2 stores FLAC through the same library.
        if audio:
            first = next(iter(audio.values()))
            try:
                buffer = io.BytesIO()
                sf.write(buffer, first[0], first[1], format="FLAC", subtype="PCM_16")
                buffer.seek(0)
                back, _ = sf.read(buffer, dtype="int16", always_2d=True)
                result["flac_ok"] = bool(np.array_equal(back, first[0]))
            except Exception as error:
                result["flac_ok"] = False
                result["flac_error"] = f"{type(error).__name__}: {error}"
            report.add(
                "FLAC encoding through soundfile (needed in Phase 2): "
                + ("OK, lossless." if result["flac_ok"] else f"PROBLEM {result.get('flac_error', 'data changed')}")
            )
            report.add()

        if "mic" in audio and "system" in audio:
            echo = estimate_echo(
                to_mono_float(audio["mic"][0]), audio["mic"][1], to_mono_float(audio["system"][0]), audio["system"][1]
            )
            result["echo"] = echo
            if not echo["measured"]:
                text = f"Offset between the tracks: not measured ({echo['reason']})."
            elif echo["echo"]:
                text = (
                    f"The microphone track contains the system audio (match {echo['correlation']}), "
                    f"which is what loudspeakers produce. Offset between the tracks: {echo['offset_ms']} ms "
                    "(positive: the microphone has the sound later)."
                )
            else:
                text = (
                    f"The microphone track does not contain the system audio (match {echo['correlation']}), "
                    "which is what headphones produce. The offset between the tracks cannot be measured "
                    "this way; both were placed on one clock while recording."
                )
            say("  " + text)
            report.add(text)
            report.add()

        answers = {}
        if playback:
            for name, label in (("mic", "your microphone"), ("system", "the computer's output")):
                if name not in audio:
                    continue
                if result["tracks"][name].get("verdict") in ("no data", "silent"):
                    answers[name] = "not played (silent)"
                    continue
                say()
                say(f"Playing back the {name} track ({label}), {seconds} seconds ...")
                error = play_track(pa, pyaudio, audio[name][0], audio[name][1])
                if error:
                    say(f"  Playback failed: {error}")
                    say(f"  Open {OUT_DIR / (name + '.wav')} in a media player and listen to it.")
                answers[name] = ask_yes_no(f"Was {label} audible and clear in that track?")
            rows = [[name, answers[name]] for name in answers]
            if rows:
                report.add("Listening check (your answers):")
                report.add()
                report.table(["Track", "Audible and clear"], rows)
        result["answers"] = answers
        return result
    finally:
        pa.terminate()


def tracks_on_disk() -> dict:
    """Level check of recordings left by an earlier run (for --skip-audio)."""
    import soundfile as sf

    tracks = {}
    for name in ("mic", "system"):
        path = OUT_DIR / f"{name}.wav"
        if not path.is_file():
            continue
        data, rate = sf.read(str(path), dtype="int16", always_2d=True)
        info = level_stats(to_mono_float(data), rate)
        info.update({"present": True, "file": str(path)})
        tracks[name] = info
    return tracks


# ---------------------------------------------------------------------------
# Models: tell the size, ask, then download into data/models
# ---------------------------------------------------------------------------


def whisper_present(spec: dict = WHISPER) -> bool:
    model_bin = spec["dir"] / "model.bin"
    return (
        model_bin.is_file()
        and model_bin.stat().st_size == spec["model_bin_size"]
        and all((spec["dir"] / f).is_file() for f in spec["files"])
        and not (spec["dir"] / UNFINISHED).exists()
    )


def file_present(spec: dict) -> bool:
    return spec["path"].is_file() and spec["path"].stat().st_size > 0


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def tls_context():
    """Verify servers against the Windows certificate store. Python's own
    certificate list fails for github.com on some Windows installations."""
    import ssl

    try:
        import truststore

        return truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    except ImportError:
        return ssl.create_default_context()


def download_file(url: str, target: Path, expected_size: int, expected_sha256: str | None) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_name(target.name + ".part")
    request = urllib.request.Request(url, headers={"User-Agent": "nottee-preflight"})
    with urllib.request.urlopen(request, timeout=60, context=tls_context()) as response, open(part, "wb") as handle:
        total = int(response.headers.get("Content-Length") or 0)
        if total and total != expected_size:
            raise RuntimeError(f"the server now offers {total} bytes, expected {expected_size}; not downloaded")
        done = 0
        while True:
            block = response.read(1 << 18)
            if not block:
                break
            handle.write(block)
            done += len(block)
            if sys.stdout.isatty():
                sys.stdout.write(f"\r    {human_size(done)} of {human_size(expected_size)} ")
                sys.stdout.flush()
    if sys.stdout.isatty():
        sys.stdout.write("\n")
    if part.stat().st_size != expected_size:
        raise RuntimeError(f"download incomplete: {part.stat().st_size} of {expected_size} bytes")
    if expected_sha256 and sha256_of(part) != expected_sha256:
        part.unlink()
        raise RuntimeError("checksum does not match; the file was deleted")
    part.replace(target)


def download_segmentation() -> None:
    archive = SEGMENTATION["path"].with_name("segmentation.tar.bz2")
    download_file(SEGMENTATION["url"], archive, SEGMENTATION["size"], SEGMENTATION["sha256"])
    try:
        with tarfile.open(archive, "r:bz2") as tar:
            member = tar.getmember(SEGMENTATION["member"])
            source = tar.extractfile(member)
            if source is None:
                raise RuntimeError("model.onnx is not a regular file in the archive")
            # Only this one file is written, to a path chosen here.
            with source, open(SEGMENTATION["path"], "wb") as handle:
                shutil.copyfileobj(source, handle)
    finally:
        archive.unlink(missing_ok=True)


def download_whisper(spec: dict = WHISPER) -> None:
    """In pieces, several at a time, each kept on the disk (see fetch_wheels.py),
    so that a download that was paused or cut off goes on where it was. The
    library of Hugging Face keeps nothing of a file it did not finish (seen on
    31 December 2026)."""
    import fetch_wheels as fetch

    urllib.request.install_opener(urllib.request.build_opener(urllib.request.HTTPSHandler(context=tls_context())))
    folder = spec["dir"]
    folder.mkdir(parents=True, exist_ok=True)
    (folder / UNFINISHED).touch()
    # Left behind by the library that downloaded models before version 2.1.
    shutil.rmtree(folder / ".cache", ignore_errors=True)
    tail = f"{spec['repo']}/resolve/{spec['revision']}/"
    for name in spec["files"]:
        if name == "model.bin":
            continue
        wanted = spec["small_sha256"][name]
        if (folder / name).is_file() and sha256_of(folder / name) == wanted:
            continue
        part = folder / (name + ".part")
        with fetch.open_url(HUGGING_FACE + tail + name) as answer:
            part.write_bytes(answer.read())
        if sha256_of(part) != wanted:
            part.unlink()
            raise RuntimeError(f"{name}: the checksum does not match; the file was deleted")
        part.replace(folder / name)
    model_bin = folder / "model.bin"
    if model_bin.is_file() and sha256_of(model_bin) != spec["model_bin_sha256"]:
        model_bin.unlink()
    if not model_bin.is_file():
        item = {
            "name": "model.bin",
            "tail": tail + "model.bin",
            "size": spec["model_bin_size"],
            "sha256": spec["model_bin_sha256"],
        }
        stop = threading.Event()
        with ThreadPoolExecutor(max_workers=MODEL_CONNECTIONS) as pool:
            jobs = [
                pool.submit(
                    fetch.fetch_piece, item, number, start, length, folder, [HUGGING_FACE], fetch.Meter(0), stop
                )
                for number, (start, length) in enumerate(fetch.pieces_of(item))
            ]
            try:
                for job in as_completed(jobs):
                    job.result()
            except BaseException:
                stop.set()
                pool.shutdown(cancel_futures=True)
                raise
        fetch.join(item, folder)  # checks the size and the SHA-256
    (folder / UNFINISHED).unlink(missing_ok=True)


class ModelMeter:
    """While models are downloaded, prints "MODELS <bytes done> <bytes in all>"
    once a second. The nottee window makes its progress bar from these lines.
    They come from the size on disk."""

    def __init__(self, missing: list[dict]):
        self.total = sum(spec["size"] for spec in missing)
        self.finished = 0
        self.folder: Path | None = None
        self.before = 0
        self.limit = 0
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)

    @staticmethod
    def _bytes(folder: Path) -> int:
        size = 0
        for file in folder.rglob("*"):
            try:
                if file.is_file():
                    size += file.stat().st_size
            except OSError:
                pass  # moved to its place in this moment
        return size

    def begin(self, spec: dict) -> None:
        self.folder = Path(spec.get("dir") or spec["path"].parent)
        # A download that was cut off carries on: its bytes count as done.
        self.before = 0 if "dir" in spec else self._bytes(self.folder)
        self.limit = spec["size"]

    def end(self, spec: dict) -> None:
        self.folder = None
        self.finished += spec["size"]

    def _show(self) -> None:
        folder = self.folder
        now = 0
        if folder:
            on_disk = self._bytes(folder) - self.before if folder.is_dir() else 0
            now = max(0, min(self.limit, on_disk))
        print(f"MODELS {self.finished + now} {self.total}", flush=True)

    def _run(self) -> None:
        while not self._stop.wait(1):
            self._show()

    def __enter__(self) -> ModelMeter:
        self._thread.start()
        return self

    def __exit__(self, *_: object) -> None:
        self._stop.set()
        self._thread.join(timeout=5)


def stage_models(report: Report, assume_yes: bool, want_whisper: bool, want_speakers: bool) -> dict:
    report.heading("Models")
    items = []
    if want_whisper:
        items.append((WHISPER, whisper_present(), download_whisper))
    if want_speakers:
        items.append((SEGMENTATION, file_present(SEGMENTATION), download_segmentation))
        items.append(
            (
                EMBEDDING,
                file_present(EMBEDDING),
                lambda: download_file(EMBEDDING["url"], EMBEDDING["path"], EMBEDDING["size"], EMBEDDING["sha256"]),
            )
        )
    missing = [item for item in items if not item[1]]
    status = {spec["name"]: "already in data/models" for spec, present, _ in items if present}

    if missing:
        total = sum(spec["size"] for spec, _, _ in missing)
        say("-" * 70)
        say("Models that are needed and not on this PC yet:")
        for spec, _, _ in missing:
            say(f"    {human_size(spec['size']):>9}   {spec['name']}")
        say(f"    {human_size(total):>9}   in total, saved in {MODELS_DIR}")
        try:
            MODELS_DIR.mkdir(parents=True, exist_ok=True)
            free = shutil.disk_usage(MODELS_DIR).free
            say(f"    Free space on that drive: {human_size(free)}")
        except OSError:
            free = None
        say("They come from huggingface.co (Whisper) and github.com (speaker models).")
        say("-" * 70)
        if free is not None and free < total * 2.1:  # the pieces and the whole file, for a moment
            answer = "no"
            say("Not enough free disk space. Nothing was downloaded.")
        elif assume_yes:
            answer = "yes"
            say("Downloading (--yes was given).")
        else:
            answer = ask_yes_no(f"Download {human_size(total)} now?", default="n")
        if answer != "yes":
            for spec, _, _ in missing:
                status[spec["name"]] = "not downloaded (you answered no)" if answer == "no" else "not downloaded"
        else:
            with ModelMeter([spec for spec, _, _ in missing]) if assume_yes else contextlib.nullcontext() as meter:
                for spec, _, fetch in missing:
                    say(f"  Downloading {spec['name']} ...")
                    if meter:
                        meter.begin(spec)
                    try:
                        fetch()
                        status[spec["name"]] = f"downloaded, {human_size(spec['size'])}"
                    except Exception as error:
                        status[spec["name"]] = f"DOWNLOAD FAILED: {type(error).__name__}: {error}"
                        say(f"  PROBLEM: {status[spec['name']]}")
                    if meter:
                        meter.end(spec)
        say()
    report.table(["Model", "Status"], [[spec["name"], status.get(spec["name"], "")] for spec, _, _ in items])
    return {
        "whisper": whisper_present() if want_whisper else False,
        "speakers": (file_present(SEGMENTATION) and file_present(EMBEDDING)) if want_speakers else False,
        "status": status,
    }


# ---------------------------------------------------------------------------
# Child stages (run as: preflight.py --stage NAME --json-out FILE)
# ---------------------------------------------------------------------------


class StageResult(dict):
    """Result of a child stage, written to disk after every step so that the
    parent can see how far it came if the process is ended by a native error."""

    def __init__(self, path: Path):
        super().__init__()
        self._path = path
        self["ok"] = False
        self["step"] = "starting"

    def step(self, name: str) -> None:
        self["step"] = name
        self.save()

    def save(self) -> None:
        self._path.write_text(json.dumps(self, ensure_ascii=False, indent=1), encoding="utf-8")


def child_gpu_info(result: StageResult) -> None:
    result["dll_dirs"] = [str(d) for d in add_nvidia_dll_dirs()]
    result.step("importing ctranslate2")
    import ctranslate2

    result["ctranslate2"] = ctranslate2.__version__
    result.step("counting CUDA devices")
    result["cuda_devices"] = ctranslate2.get_cuda_device_count()
    result.step("reading CPU compute types")
    result["cpu_types"] = sorted(ctranslate2.get_supported_compute_types("cpu"))
    result.step("reading GPU compute types")
    if result["cuda_devices"] > 0:
        result["cuda_types"] = sorted(ctranslate2.get_supported_compute_types("cuda"))
    else:
        result["cuda_types"] = []
    result["ok"] = True
    result.step("done")


def transcribe_once(model, path: Path, language: str | None, task: str = "transcribe") -> dict:
    """task "transcribe" writes each language as spoken; "translate" writes
    everything in English. Without a forced language the language is detected
    again for every segment, because meetings mix English and Malayalam."""
    started = time.perf_counter()
    segments, info = model.transcribe(
        str(path),
        task=task,
        language=language,
        multilingual=language is None,
        beam_size=5,
        vad_filter=True,  # skip silence, where Whisper invents text
        condition_on_previous_text=False,  # no carry-over of earlier text
    )
    texts = [segment.text.strip() for segment in segments]  # the work happens while iterating
    elapsed = time.perf_counter() - started
    return {
        "elapsed_s": round(elapsed, 2),
        "audio_s": round(float(info.duration), 2),
        "speech_s": round(float(getattr(info, "duration_after_vad", info.duration)), 2),
        "speed": round(float(info.duration) / elapsed, 1) if elapsed > 0 else None,
        "language": info.language,
        "language_probability": round(float(info.language_probability), 2),
        "segments": len(texts),
        "text": " ".join(t for t in texts if t),
    }


def child_whisper(result: StageResult, compute_type: str, tracks: list[str], language: str | None) -> None:
    result["compute_type"] = compute_type
    add_nvidia_dll_dirs()
    result["gpu_before_mib"] = gpu_memory_used()
    watcher = GpuMemoryWatcher()
    watcher.start()
    try:
        result.step("importing faster-whisper")
        from faster_whisper import WhisperModel

        result.step(f"loading Whisper medium on the GPU with {compute_type}")
        started = time.perf_counter()
        model = WhisperModel(str(WHISPER["dir"]), device="cuda", compute_type=compute_type, local_files_only=True)
        result["load_s"] = round(time.perf_counter() - started, 1)
        result["actual_compute_type"] = str(getattr(model.model, "compute_type", "unknown"))
        result["gpu_after_load_mib"] = gpu_memory_used()
        say(f"    loaded in {result['load_s']} s as {result['actual_compute_type']}")

        result["runs"] = {}
        if tracks:
            result.step("first transcription (includes the GPU start-up)")
            warm = transcribe_once(model, OUT_DIR / f"{tracks[0]}.wav", language)
            result["warm_up"] = {"track": tracks[0], "elapsed_s": warm["elapsed_s"], "speed": warm["speed"]}
            say(f"    first run on {tracks[0]}: {warm['elapsed_s']} s (includes GPU start-up)")
        for name in tracks:
            result.step(f"transcribing {name}")
            run = transcribe_once(model, OUT_DIR / f"{name}.wav", language)
            result["runs"][name] = run
            result.step(f"translating {name} to English")
            english = transcribe_once(model, OUT_DIR / f"{name}.wav", language, task="translate")
            result.setdefault("english", {})[name] = english
            say(f"    {name}, to English: {english['elapsed_s']} s = {english['speed']} x real time")
            say(
                f"    {name}: {run['audio_s']} s of audio in {run['elapsed_s']} s = {run['speed']} x real time, "
                f"language {run['language']} ({run['language_probability']})"
            )
        result["ok"] = True
        result.step("done")
    finally:
        watcher.stop()
        watcher.join(timeout=2)
        result["gpu_peak_mib"] = watcher.peak
        result.save()


def child_speakers(result: StageResult, tracks: list[str]) -> None:
    import numpy as np

    result.step("importing sherpa-onnx")
    import sherpa_onnx
    from faster_whisper import decode_audio

    threads = max(1, min(4, os.cpu_count() or 1))
    result["threads"] = threads
    result["sherpa_onnx"] = getattr(sherpa_onnx, "__version__", "unknown")

    result.step("decoding the recordings to 16 kHz mono")
    samples = {name: decode_audio(str(OUT_DIR / f"{name}.wav"), sampling_rate=16000) for name in tracks}

    result.step("loading the voice embedding model")
    config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
        model=str(EMBEDDING["path"]), num_threads=threads, debug=False, provider="cpu"
    )
    if not config.validate():
        raise RuntimeError(f"embedding model configuration is not valid: {config}")
    started = time.perf_counter()
    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config)
    result["embedding_load_s"] = round(time.perf_counter() - started, 2)
    result["embedding_dim"] = int(extractor.dim)

    result["embedding"] = {}
    vectors = {}
    for name in tracks:
        result.step(f"computing a voice embedding for {name}")
        audio = samples[name]
        started = time.perf_counter()
        stream = extractor.create_stream()
        stream.accept_waveform(sample_rate=16000, waveform=audio)
        stream.input_finished()
        if not extractor.is_ready(stream):
            result["embedding"][name] = {"error": "the recording is too short for this model"}
            continue
        vector = np.array(extractor.compute(stream), dtype=np.float64)
        elapsed = time.perf_counter() - started
        seconds = len(audio) / 16000.0
        vectors[name] = vector
        result["embedding"][name] = {
            "audio_s": round(seconds, 1),
            "elapsed_s": round(elapsed, 2),
            "speed": round(seconds / elapsed, 1) if elapsed > 0 else None,
        }
        say(f"    embedding of {name}: {seconds:.0f} s of audio in {elapsed:.2f} s")
    if len(vectors) == 2:
        a, b = vectors["mic"], vectors["system"]
        denom = float(np.linalg.norm(a) * np.linalg.norm(b))
        result["similarity_mic_system"] = round(float(np.dot(a, b) / denom), 2) if denom else None

    result.step("loading the speaker splitting models")
    track = "system" if "system" in tracks else tracks[0]
    config = sherpa_onnx.OfflineSpeakerDiarizationConfig(
        segmentation=sherpa_onnx.OfflineSpeakerSegmentationModelConfig(
            pyannote=sherpa_onnx.OfflineSpeakerSegmentationPyannoteModelConfig(model=str(SEGMENTATION["path"])),
            num_threads=threads,
            debug=False,
            provider="cpu",
        ),
        embedding=sherpa_onnx.SpeakerEmbeddingExtractorConfig(
            model=str(EMBEDDING["path"]), num_threads=threads, debug=False, provider="cpu"
        ),
        clustering=sherpa_onnx.FastClusteringConfig(num_clusters=-1, threshold=0.5),
        min_duration_on=0.3,
        min_duration_off=0.5,
    )
    if not config.validate():
        raise RuntimeError("speaker splitting configuration is not valid (model files missing?)")
    started = time.perf_counter()
    diarizer = sherpa_onnx.OfflineSpeakerDiarization(config)
    result["diarization_load_s"] = round(time.perf_counter() - started, 2)
    if diarizer.sample_rate != 16000:
        raise RuntimeError(f"the speaker splitting model expects {diarizer.sample_rate} Hz, not 16000 Hz")

    result.step(f"splitting {track} into speakers")
    audio = samples[track]
    started = time.perf_counter()
    segments = diarizer.process(audio).sort_by_start_time()
    elapsed = time.perf_counter() - started
    seconds = len(audio) / 16000.0
    found = [{"start": round(s.start, 2), "end": round(s.end, 2), "speaker": int(s.speaker)} for s in segments]
    result["diarization"] = {
        "track": track,
        "audio_s": round(seconds, 1),
        "elapsed_s": round(elapsed, 2),
        "speed": round(seconds / elapsed, 1) if elapsed > 0 else None,
        "speakers": len({s["speaker"] for s in found}),
        "segments": found,
    }
    say(
        f"    speaker splitting of {track}: {seconds:.0f} s of audio in {elapsed:.2f} s, "
        f"{result['diarization']['speakers']} speaker(s)"
    )
    result["ok"] = True
    result.step("done")


def run_child_stage(args: argparse.Namespace) -> int:
    setup_console()
    result = StageResult(Path(args.json_out))
    result.save()
    tracks = [t for t in (args.tracks or "").split(",") if t]
    try:
        if args.stage == "gpu-info":
            child_gpu_info(result)
        elif args.stage == "whisper":
            child_whisper(result, args.compute_type, tracks, args.language)
        elif args.stage == "speakers":
            child_speakers(result, tracks)
        else:
            raise ValueError(f"unknown stage {args.stage}")
    except Exception as error:
        result["error"] = f"{type(error).__name__}: {error}"
        result["traceback"] = traceback.format_exc(limit=6)
        result.save()
        say(f"    FAILED while {result['step']}: {result['error']}")
        return 1
    return 0


def run_stage(name: str, extra: list[str], timeout: int) -> dict:
    """Runs one child stage and returns its result, also when it crashed."""
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    suffix = "-" + extra[extra.index("--compute-type") + 1] if "--compute-type" in extra else ""
    out_path = OUT_DIR / f"stage-{name}{suffix}.json"
    out_path.unlink(missing_ok=True)
    command = [sys.executable, str(Path(__file__).resolve()), "--stage", name, "--json-out", str(out_path)] + extra
    try:
        proc = subprocess.run(
            command, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace", timeout=timeout
        )
        code, stderr = proc.returncode, proc.stderr or ""
    except subprocess.TimeoutExpired as error:
        code, stderr = -1, (error.stderr or "") if isinstance(error.stderr, str) else ""
        stderr += f"\nstopped after {timeout} seconds"
    try:
        result = json.loads(out_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        result = {"ok": False, "step": "starting"}
    result["exit_code"] = code
    tail = "\n".join(stderr.strip().splitlines()[-12:])
    if tail:
        result["stderr"] = tail
    if code != 0 and not result.get("error"):
        result["ok"] = False
        result["error"] = (
            f"the process ended (exit code {code}) while {result.get('step', 'starting')}. "
            "This is what a missing or unsuitable CUDA / cuDNN library looks like."
        )
    if not result.get("ok") and tail:
        say("    last lines of the error output:")
        for line in tail.splitlines():
            say("      " + line)
    return result


# ---------------------------------------------------------------------------
# Report sections for the child stages
# ---------------------------------------------------------------------------


def report_failure(report: Report, what: str, result: dict) -> None:
    report.add(f"**PROBLEM:** {what} failed while {result.get('step', 'starting')}.")
    report.add()
    report.code((result.get("error") or "no error text") + ("\n\n" + result["stderr"] if result.get("stderr") else ""))


def report_gpu_info(report: Report, info: dict) -> None:
    report.heading("GPU compute types (CTranslate2)")
    if not info.get("ok"):
        report_failure(report, "Reading the GPU compute types", info)
        return
    report.table(
        ["Item", "Value"],
        [
            ["CTranslate2", info.get("ctranslate2")],
            ["CUDA devices seen", info.get("cuda_devices")],
            ["Compute types on the GPU", ", ".join(info.get("cuda_types") or []) or "none"],
            ["Compute types on the CPU", ", ".join(info.get("cpu_types") or [])],
        ],
    )


def report_whisper(report: Report, runs: dict[str, dict], language: str | None) -> None:
    report.heading("Whisper medium on the GPU")
    report.add(
        f"Model: `{WHISPER['repo']}` at revision `{WHISPER['revision'][:12]}`. Language: "
        f"{language or 'detected automatically for every segment'}. Voice-activity filter on, beam size 5. "
        "Each track is written twice: as spoken, and with everything translated to English. "
        "The clips are short, so the speeds are a first indication, not a benchmark."
    )
    report.add()
    rows = []
    for compute_type, result in runs.items():
        before, loaded, peak = (
            result.get("gpu_before_mib"),
            result.get("gpu_after_load_mib"),
            result.get("gpu_peak_mib"),
        )
        memory = "-"
        if before is not None and peak is not None:
            after_load = f"{loaded - before} MiB after loading, " if loaded is not None else ""
            memory = f"{after_load}{peak - before} MiB at the peak (on top of {before} MiB already in use)"
        if not result.get("ok"):
            rows.append([compute_type, "FAILED", "-", "-", "-", memory])
            continue
        speeds = ", ".join(f"{name} {run['speed']} x" for name, run in result.get("runs", {}).items()) or "-"
        warm = result.get("warm_up")
        rows.append(
            [
                compute_type,
                result.get("actual_compute_type"),
                f"{result.get('load_s')} s",
                speeds,
                f"{warm['elapsed_s']} s" if warm else "-",
                memory,
            ]
        )
    report.table(
        [
            "Asked for",
            "Ran as",
            "Load time",
            "Speed against real time",
            "First run (with GPU start-up)",
            "GPU memory used by Whisper",
        ],
        rows,
    )
    for compute_type, result in runs.items():
        if not result.get("ok"):
            report_failure(report, f"Whisper with {compute_type}", result)
            continue
        for name, run in result.get("runs", {}).items():
            report.add(
                f"**{compute_type}, {name} track:** language `{run['language']}` "
                f"(probability {run['language_probability']}), {run['speech_s']} s of speech in "
                f"{run['audio_s']} s of audio, {run['segments']} segments, {run['elapsed_s']} s to transcribe."
            )
            report.add()
            report.add("As spoken:")
            report.add()
            report.add("> " + (run["text"] or "(no speech found)"))
            report.add()
            english = (result.get("english") or {}).get(name)
            if english:
                report.add(
                    f"Everything in English (Whisper's translate task, {english['elapsed_s']} s, "
                    f"{english['speed']} x real time):"
                )
                report.add()
                report.add("> " + (english["text"] or "(no speech found)"))
                report.add()


def report_speakers(report: Report, result: dict) -> None:
    report.heading("Speaker models on the CPU (sherpa-onnx)")
    if not result.get("ok"):
        report_failure(report, "The speaker models", result)
        if not result.get("embedding"):
            return
    rows = [
        ["sherpa-onnx", result.get("sherpa_onnx")],
        ["CPU threads used", result.get("threads")],
        ["Embedding model load time", f"{result.get('embedding_load_s')} s"],
        ["Embedding size", f"{result.get('embedding_dim')} numbers"],
    ]
    for name, item in (result.get("embedding") or {}).items():
        if "error" in item:
            rows.append([f"Embedding of the {name} track", item["error"]])
        else:
            rows.append(
                [
                    f"Embedding of the {name} track",
                    f"{item['audio_s']} s of audio in {item['elapsed_s']} s = {item['speed']} x real time",
                ]
            )
    if result.get("similarity_mic_system") is not None:
        rows.append(
            [
                "Similarity of the two tracks' voices",
                f"{result['similarity_mic_system']} (1.0 = same voice; low is expected for different people)",
            ]
        )
    diarization = result.get("diarization")
    if diarization:
        rows.append(["Speaker splitting load time", f"{result.get('diarization_load_s')} s"])
        rows.append(
            [
                f"Speaker splitting of the {diarization['track']} track",
                f"{diarization['audio_s']} s of audio in {diarization['elapsed_s']} s = "
                f"{diarization['speed']} x real time",
            ]
        )
        rows.append(["Speakers found", diarization["speakers"]])
    report.table(["Item", "Value"], rows)
    if diarization and diarization["segments"]:
        report.add("Segments found:")
        report.add()
        report.code(
            "\n".join(
                f"{s['start']:7.2f} - {s['end']:7.2f}  speaker {s['speaker']}" for s in diarization["segments"][:60]
            )
        )


# ---------------------------------------------------------------------------
# System information
# ---------------------------------------------------------------------------


def total_ram_gb() -> float | None:
    try:
        import ctypes

        class MemoryStatus(ctypes.Structure):
            _fields_ = [
                ("dwLength", ctypes.c_ulong),
                ("dwMemoryLoad", ctypes.c_ulong),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]

        status = MemoryStatus()
        status.dwLength = ctypes.sizeof(MemoryStatus)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            return round(status.ullTotalPhys / 2**30, 1)
    except Exception:
        pass
    return None


def report_system(report: Report) -> dict | None:
    gpu = query_gpu()
    report.heading("System")
    ram = total_ram_gb()
    report.table(
        ["Item", "Value"],
        [
            ["Windows", platform.platform()],
            ["Python", f"{platform.python_version()} ({platform.architecture()[0]})"],
            ["Processor", f"{platform.processor() or 'unknown'}, {os.cpu_count()} logical cores"],
            ["Memory", f"{ram} GB" if ram else "unknown"],
            ["GPU", f"{gpu['name']}, {gpu['memory_total_mib']} MiB" if gpu else "nvidia-smi did not answer"],
            ["NVIDIA driver", gpu["driver"] if gpu else "unknown"],
        ],
    )
    report.add("Installed packages:")
    report.add()
    report.table(["Package", "Version"], package_versions())
    return gpu


# ---------------------------------------------------------------------------
# Self-test of the parts that need no hardware
# ---------------------------------------------------------------------------


def self_test() -> int:
    import tempfile

    import numpy as np

    rate = 48000
    failures = []

    def check(name: str, condition: bool, detail: str = "") -> None:
        say(f"  {'ok    ' if condition else 'FAILED'} {name}{(' - ' + detail) if detail and not condition else ''}")
        if not condition:
            failures.append(name)

    # Chunks of 20 ms that arrive on time fill the track without gaps.
    n = rate // 50
    tone = (np.sin(np.arange(n) * 2 * np.pi * 440 / rate) * 10000).astype(np.int16)
    stereo = np.repeat(tone[:, None], 2, axis=1).tobytes()
    chunks = [(100.0 + (i + 1) * 0.02, stereo) for i in range(100)]
    data, stats = assemble_track(chunks, 100.0, rate, 2, 2 * rate)
    check("continuous chunks: nothing padded", stats["gaps"] == 0 and stats["captured_s"] == 2.0, str(stats))
    check("continuous chunks: shape", data.shape == (2 * rate, 2))

    # A loopback device that pauses for one second leaves one second of silence.
    chunks = [(100.0 + (i + 1) * 0.02, stereo) for i in range(25)]
    chunks += [(101.5 + (i + 1) * 0.02, stereo) for i in range(25)]
    data, stats = assemble_track(chunks, 100.0, rate, 2, 2 * rate)
    check("paused source: one gap of 1 s", stats["gaps"] == 1 and abs(stats["gaps_s"] - 1.0) < 0.01, str(stats))
    check("paused source: silence where nothing arrived", not data[int(0.6 * rate) : int(1.4 * rate)].any())
    check("paused source: sound after the pause", bool(data[int(1.6 * rate) : int(1.9 * rate)].any()))

    data, stats = assemble_track([], 100.0, rate, 2, rate)
    check("no chunks: all silence", stats["chunks"] == 0 and not data.any())

    check(
        "level: digital silence is silent", level_stats(np.zeros(rate, dtype=np.float32), rate)["verdict"] == "silent"
    )
    check(
        "level: speech-level tone is ok",
        level_stats(to_mono_float(np.repeat(tone[:, None], 2, axis=1)), rate)["verdict"] == "ok",
    )
    faint = (np.random.default_rng(1).standard_normal(rate) * 0.002).astype(np.float32)
    check("level: faint noise is very quiet", level_stats(faint, rate)["verdict"] == "very quiet")
    check("level: empty track is no data", level_stats(np.zeros(0, dtype=np.float32), rate)["verdict"] == "no data")

    # Bursts of noise; the microphone copy is 60 ms late and has its own noise.
    rng = np.random.default_rng(7)
    gate = np.repeat(rng.random(100) > 0.5, rate // 10).astype(np.float32)
    system = rng.standard_normal(len(gate)).astype(np.float32) * 0.3 * gate
    delay = int(0.06 * rate)
    mic = np.concatenate([np.zeros(delay, dtype=np.float32), system[:-delay]]) * 0.5
    mic += rng.standard_normal(len(mic)).astype(np.float32) * 0.01
    echo = estimate_echo(mic, rate, system, rate)
    check("echo: found with loudspeakers", echo["measured"] and echo["echo"], str(echo))
    check("echo: offset close to 60 ms", echo["measured"] and abs(echo["offset_ms"] - 60) <= 10, str(echo))
    other_gate = np.repeat(rng.random(100) > 0.5, rate // 10).astype(np.float32)
    other = rng.standard_normal(len(gate)).astype(np.float32) * 0.3 * other_gate
    echo = estimate_echo(other, rate, system, rate)
    check("echo: not found with unrelated tracks", echo["measured"] and not echo["echo"], str(echo))

    check(
        "driver version parsing",
        parse_version("581.57") == (581, 57)
        and parse_version("576.02")[:2] >= MIN_DRIVER
        and parse_version("560.94")[:2] < MIN_DRIVER,
    )
    check("sizes", human_size(1_530_571_735) == "1.53 GB" and human_size(26_530_589) == "27 MB")

    with tempfile.TemporaryDirectory() as folder:
        report = Report(Path(folder) / "report.md")
        report.heading("Test")
        report.table(["A", "B"], [["x|y", 1]])
        report.code("text")
        report.save([["Check", "OK", "detail"]])
        text = report.path.read_text(encoding="utf-8")
        check("report file", "## Summary" in text and "x/y" in text and "## Test" in text)

    try:
        import soundfile as sf

        buffer = io.BytesIO()
        sf.write(buffer, data, rate, format="FLAC", subtype="PCM_16")
        buffer.seek(0)
        back, _ = sf.read(buffer, dtype="int16", always_2d=True)
        check("FLAC round trip through soundfile", bool(np.array_equal(back, data)))
    except ImportError:
        say("  skipped FLAC round trip (soundfile is not installed here)")

    say()
    say("Self-test passed." if not failures else f"Self-test FAILED: {', '.join(failures)}")
    return 1 if failures else 0


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------


def build_summary(state: dict) -> list[list]:
    rows = []
    audio = state.get("audio")
    if audio is None:
        rows.append(["Recording", "NOT RUN", state.get("audio_skip", "")])
    elif audio.get("error"):
        rows.append(["Recording", "PROBLEM", audio["error"]])
    for name, label in (("mic", "Microphone track"), ("system", "System (loopback) track")):
        track = (state.get("tracks") or {}).get(name)
        if track is None:
            if audio is not None and not audio.get("error"):
                failed = (audio.get("tracks") or {}).get(name) or {}
                detail = failed.get("verdict", "no recording")
                if detail.startswith("skipped"):
                    rows.append([label, "NOT RUN", detail])
                    continue
                if failed.get("error"):
                    detail += f": {failed['error']}"
                rows.append([label, "PROBLEM", detail])
            continue
        verdict = track.get("verdict", "unknown")
        answer = (audio or {}).get("answers", {}).get(name)
        detail = f"level check: {verdict}"
        if track.get("peak_db") is not None and track.get("present"):
            detail += f", peak {fmt_db(track['peak_db'])}"
        if answer:
            detail += f"; audible to you: {answer}"
        good = verdict == "ok" and answer in (None, "yes")
        rows.append([label, "OK" if good else "PROBLEM", detail])
    echo = (audio or {}).get("echo")
    if echo:
        if not echo.get("measured"):
            rows.append(["Tracks in sync", "NOT MEASURED", echo.get("reason", "")])
        elif echo["echo"]:
            good = abs(echo["offset_ms"]) <= 150
            rows.append(
                ["Tracks in sync", "OK" if good else "PROBLEM", f"offset {echo['offset_ms']} ms (loudspeakers)"]
            )
        else:
            rows.append(["Tracks in sync", "NOT MEASURED", "no system audio in the microphone track (headphones)"])

    failed = [name for name, status in (state.get("models") or {}).items() if "FAILED" in status]
    if failed:
        rows.append(["Model download", "PROBLEM", "; ".join(failed) + ": see 'Models'"])

    info = state.get("gpu_info")
    if info is None:
        rows.append(["GPU compute types", "NOT RUN", state.get("whisper_skip", "")])
    elif not info.get("ok"):
        rows.append(["GPU compute types", "PROBLEM", info.get("error", "")])
    else:
        types = info.get("cuda_types") or []
        rows.append(["GPU compute types", "OK" if types else "PROBLEM", ", ".join(types) or "no CUDA device seen"])
    for compute_type in ("int8", "float32"):
        result = (state.get("whisper") or {}).get(compute_type)
        label = f"Whisper medium, {compute_type}"
        if result is None:
            rows.append([label, "NOT RUN", state.get("whisper_skip", "")])
        elif not result.get("ok"):
            rows.append([label, "PROBLEM", result.get("error", "")])
        else:
            speeds = [run["speed"] for run in result.get("runs", {}).values() if run.get("speed")]
            before, peak = result.get("gpu_before_mib"), result.get("gpu_peak_mib")
            memory = f", {peak - before} MiB of GPU memory" if before is not None and peak is not None else ""
            if speeds:
                rows.append(
                    [
                        label,
                        "OK" if min(speeds) > 1 else "PROBLEM",
                        f"{min(speeds)} x real time at the slowest{memory}; ran as {result.get('actual_compute_type')}",
                    ]
                )
            else:
                rows.append([label, "LOADED", f"no recording to transcribe{memory}"])
    if state.get("whisper") or {}:
        rows.append(
            [
                "Transcript quality",
                "YOUR CALL",
                "read both texts (as spoken, and in English) under 'Whisper medium on the GPU'",
            ]
        )

    speakers = state.get("speakers")
    if speakers is None:
        rows.append(["Speaker models on the CPU", "NOT RUN", state.get("speakers_skip", "")])
    elif not speakers.get("ok"):
        rows.append(["Speaker models on the CPU", "PROBLEM", speakers.get("error", "")])
    else:
        diarization = speakers.get("diarization") or {}
        embedding = [item["speed"] for item in (speakers.get("embedding") or {}).values() if item.get("speed")]
        rows.append(
            [
                "Speaker models on the CPU",
                "OK",
                f"embedding {min(embedding) if embedding else '-'} x real time, "
                f"speaker splitting {diarization.get('speed', '-')} x real time, "
                f"{diarization.get('speakers', '-')} speaker(s) found",
            ]
        )
    return rows


def main_preflight(args: argparse.Namespace) -> int:
    setup_console()
    report = Report(REPORT_PATH)
    state: dict = {}

    def save() -> None:
        report.save(build_summary(state))

    say("=== nottee pre-flight ===")
    say(f"The report is written to {REPORT_PATH}")
    say()
    report_system(report)
    save()

    # 1. Audio
    if args.skip_audio:
        state["audio_skip"] = "--skip-audio was given"
        try:
            state["tracks"] = tracks_on_disk()
        except Exception as error:
            state["tracks"] = {}
            say(f"Could not read earlier recordings: {error}")
        report.heading("Test recording")
        report.add(
            "Skipped (`--skip-audio`). "
            + (
                "Recordings from an earlier run were used: " + ", ".join(state["tracks"]) + "."
                if state["tracks"]
                else "No earlier recordings were found."
            )
        )
    else:
        try:
            state["audio"] = stage_audio(report, args.seconds, not args.no_playback, not args.no_mic)
        except Exception as error:
            state["audio"] = {"error": f"{type(error).__name__}: {error}", "tracks": {}}
            report.add(f"**PROBLEM:** the audio step stopped: {state['audio']['error']}")
            report.add()
            report.code(traceback.format_exc(limit=6))
            say(f"PROBLEM: the audio step stopped: {state['audio']['error']}")
        state["tracks"] = {n: t for n, t in state["audio"].get("tracks", {}).items() if t.get("present")}
    save()
    usable = [
        name for name in ("mic", "system") if (state["tracks"].get(name) or {}).get("verdict") in ("ok", "very quiet")
    ]

    # 2. Models
    want_whisper, want_speakers = not args.skip_whisper, not args.skip_speakers
    models = {"whisper": False, "speakers": False}
    if want_whisper or want_speakers:
        try:
            models = stage_models(report, args.yes, want_whisper, want_speakers)
            state["models"] = models["status"]
        except Exception as error:
            report.add(f"**PROBLEM:** the model step stopped: {type(error).__name__}: {error}")
            say(f"PROBLEM: the model step stopped: {type(error).__name__}: {error}")
        save()

    # 3. Whisper on the GPU
    if args.skip_whisper:
        state["whisper_skip"] = "--skip-whisper was given"
    else:
        say("Reading the compute types the GPU supports ...")
        state["gpu_info"] = run_stage("gpu-info", [], timeout=180)
        if state["gpu_info"].get("ok"):
            say(f"    GPU: {', '.join(state['gpu_info'].get('cuda_types') or []) or 'no CUDA device seen'}")
        report_gpu_info(report, state["gpu_info"])
        save()
        if not models["whisper"]:
            state["whisper_skip"] = "the Whisper model is not in data/models"
            say("Whisper is skipped: the model is not in data/models.")
        else:
            if not usable:
                say("No usable recording: Whisper is only loaded, nothing is transcribed.")
            state["whisper"] = {}
            for compute_type in ("int8", "float32"):
                say()
                say(f"Whisper medium on the GPU with {compute_type} ...")
                extra = ["--compute-type", compute_type, "--tracks", ",".join(usable)]
                if args.language:
                    extra += ["--language", args.language]
                state["whisper"][compute_type] = run_stage("whisper", extra, timeout=900)
            report_whisper(report, state["whisper"], args.language)
        save()

    # 4. Speaker models on the CPU
    if args.skip_speakers:
        state["speakers_skip"] = "--skip-speakers was given"
    elif not models["speakers"]:
        state["speakers_skip"] = "the speaker models are not in data/models"
        say("The speaker models are skipped: they are not in data/models.")
    elif not usable:
        state["speakers_skip"] = "no usable recording"
        say("The speaker models are skipped: there is no usable recording.")
    else:
        say()
        say("Speaker models on the CPU ...")
        state["speakers"] = run_stage("speakers", ["--tracks", ",".join(usable)], timeout=900)
        report_speakers(report, state["speakers"])
    save()

    summary = build_summary(state)
    say()
    say("=== Summary ===")
    for check, outcome, detail in summary:
        say(f"  {outcome:<12} {check}: {detail}")
    say()
    say(f"Report written to {REPORT_PATH}")
    say("Open it, read the transcripts, and paste the whole file back.")
    return 1 if any(row[1] == "PROBLEM" for row in summary) else 0


def download_models(assume_yes: bool) -> int:
    """Used by setup.cmd: show what is missing and how big it is, ask, and
    download into data\\models. Declining is not an error. A download that
    was wanted and did not arrive is one: the setup must not say "finished"
    then (exit code 1)."""
    setup_console()
    models = stage_models(Report(REPORT_PATH), assume_yes, True, True)
    if models["whisper"] and models["speakers"]:
        say("      All models are in data\\models.")
        return 0
    failed = [name for name, status in models["status"].items() if status.startswith("DOWNLOAD FAILED")]
    say("      Some models are missing. Recording still works; transcription and speaker")
    say("      recognition start working once they are downloaded (run this file again).")
    if failed:
        say("      Not downloaded: " + ", ".join(failed) + ".")
    # With --yes the download was agreed to beforehand, so anything still
    # missing (a failed download, too little disk space) is a failure.
    return 1 if failed or assume_yes else 0


def download_one(model: str) -> int:
    """Used by the Models window: one of the larger Whisper models. The owner
    has seen its size and agreed. What arrived before a stop is kept."""
    setup_console()
    spec = MORE_WHISPER[model]
    if whisper_present(spec):
        return 0
    try:
        MODELS_DIR.mkdir(parents=True, exist_ok=True)
        if shutil.disk_usage(MODELS_DIR).free < spec["size"] * 2.1:  # the pieces and the whole file, for a moment
            say(
                f"STOPPED: There is not enough free disk space. {human_size(int(spec['size'] * 2.1))} are needed while it is put together, half of that afterwards."
            )
            return 1
        with ModelMeter([spec]) as meter:
            meter.begin(spec)
            download_whisper(spec)
            meter.end(spec)
    except Exception as error:
        say(f"{type(error).__name__}: {error}")
        checked = "published checksum" in str(error)
        say(
            "STOPPED: The file that arrived was damaged and has been removed."
            if checked
            else "STOPPED: The download was interrupted. Check the internet connection and the free disk space."
        )
        return 1
    return 0


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="preflight", description="nottee v2 pre-flight: audio capture, Whisper on the GPU, speaker models."
    )
    parser.add_argument(
        "--seconds", type=int, default=RECORD_SECONDS, help=f"length of the test recording (default {RECORD_SECONDS})"
    )
    parser.add_argument(
        "--language", default=None, help="force a Whisper language code such as en, hi or ml (default: detect)"
    )
    parser.add_argument("--yes", action="store_true", help="download missing models without asking")
    parser.add_argument(
        "--skip-audio", action="store_true", help="do not record; reuse engine/preflight-out/*.wav from an earlier run"
    )
    parser.add_argument("--no-mic", action="store_true", help="record only the computer's output, not the microphone")
    parser.add_argument("--no-playback", action="store_true", help="do not play the tracks back or ask about them")
    parser.add_argument("--skip-whisper", action="store_true", help="skip the GPU and Whisper checks")
    parser.add_argument("--skip-speakers", action="store_true", help="skip the speaker models")
    parser.add_argument("--check-driver", action="store_true", help="only check the NVIDIA driver (used by setup.cmd)")
    parser.add_argument(
        "--check-install", action="store_true", help="only check that the packages load (used by setup.cmd)"
    )
    parser.add_argument(
        "--download-models", action="store_true", help="only show and download missing models (used by setup.cmd)"
    )
    parser.add_argument(
        "--download-model", choices=sorted(MORE_WHISPER), help="download one larger Whisper model (used by the window)"
    )
    parser.add_argument("--self-test", action="store_true", help="test the parts that need no audio device or GPU")
    parser.add_argument("--stage", help=argparse.SUPPRESS)
    parser.add_argument("--compute-type", help=argparse.SUPPRESS)
    parser.add_argument("--tracks", help=argparse.SUPPRESS)
    parser.add_argument("--json-out", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    if not 5 <= args.seconds <= 600:
        parser.error("--seconds must be between 5 and 600")
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    if args.check_driver:
        return check_driver()
    if args.check_install:
        return check_install()
    if args.download_models:
        return download_models(args.yes)
    if args.download_model:
        return download_one(args.download_model)
    if args.self_test:
        setup_console()
        return self_test()
    if args.stage:
        if not args.json_out:
            say("--stage needs --json-out")
            return 2
        return run_child_stage(args)
    if sys.platform != "win32":
        say("The pre-flight records through WASAPI and only runs on Windows.")
        return 2
    try:
        return main_preflight(args)
    except KeyboardInterrupt:
        say()
        say(f"Stopped. What was finished so far is in {REPORT_PATH}")
        return 130


if __name__ == "__main__":
    sys.exit(main())
