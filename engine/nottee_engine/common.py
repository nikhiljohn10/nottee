"""Paths, model files, GPU helpers and small utilities shared by the engine."""

from __future__ import annotations

import json
import math
import os
import shutil
import subprocess
import sys
import sysconfig
from pathlib import Path

ENGINE_DIR = Path(__file__).resolve().parent.parent
ROOT_DIR = ENGINE_DIR.parent
TARGET_RATE = 16000


def models_dir() -> Path:
    return Path(os.environ.get("NOTTEE_MODELS_DIR") or ROOT_DIR / "data" / "models")


def whisper_dir(model: str = "medium") -> Path:
    return models_dir() / f"faster-whisper-{model}"


def segmentation_model() -> Path:
    return models_dir() / "speaker" / "pyannote-segmentation-3-0.onnx"


def embedding_model() -> Path:
    return models_dir() / "speaker" / "wespeaker_en_voxceleb_resnet34_LM.onnx"


def stub_mode() -> bool:
    """Tests run the whole engine without Whisper, the GPU or the speaker
    models: NOTTEE_ENGINE_STUB=1 replaces them with small deterministic
    stand-ins that still read the real audio."""
    return os.environ.get("NOTTEE_ENGINE_STUB") == "1"


def log(*parts) -> None:
    print("[engine]", *parts, file=sys.stderr, flush=True)


def write_json_atomic(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)


def read_json(path: Path, default=None):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


def db(amplitude: float) -> float:
    return 20.0 * math.log10(amplitude) if amplitude > 0 else -120.0


# --- NVIDIA libraries installed as pip wheels ------------------------------

def nvidia_dll_dirs() -> list[Path]:
    base = Path(sysconfig.get_paths()["purelib"]) / "nvidia"
    if not base.is_dir():
        return []
    return sorted({f.parent for f in base.rglob("*.dll")})


def add_nvidia_dll_dirs() -> None:
    """cuBLAS and cuDNN live inside site-packages, where Windows does not look.
    Must run before CTranslate2 is imported."""
    dirs = nvidia_dll_dirs()
    for d in dirs:
        try:
            os.add_dll_directory(str(d))
        except (OSError, AttributeError):
            pass
    if dirs:
        os.environ["PATH"] = os.pathsep.join(str(d) for d in dirs) + os.pathsep + os.environ.get("PATH", "")


def query_gpu() -> dict | None:
    exe = shutil.which("nvidia-smi")
    if not exe:
        fallback = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "nvidia-smi.exe"
        exe = str(fallback) if fallback.exists() else None
    if not exe:
        return None
    try:
        out = subprocess.run(
            [exe, "--query-gpu=name,driver_version,memory.total,memory.used", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=15,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        parts = [p.strip() for p in out.stdout.strip().splitlines()[0].split(",")]
        return {"name": parts[0], "driver": parts[1], "memoryTotalMib": int(float(parts[2])),
                "memoryUsedMib": int(float(parts[3]))}
    except (OSError, subprocess.TimeoutExpired, IndexError, ValueError):
        return None


def models_present(model: str = "medium") -> dict:
    whisper = (whisper_dir(model) / "model.bin").is_file() and (whisper_dir(model) / "config.json").is_file()
    return {"whisper": whisper, "segmentation": segmentation_model().is_file(),
            "embedding": embedding_model().is_file()}
