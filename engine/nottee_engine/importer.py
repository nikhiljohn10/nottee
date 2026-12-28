"""Makes the recording of a meeting from a sound or video file of the owner.

    python -m nottee_engine.importer   (what to do comes as JSON on standard input)

    {"file": the copied file, "dir": audio folder of the new meeting}

The sound becomes the track of the others (system.flac, one channel, 16 kHz),
because it holds everybody's voices mixed: that is the track in which nottee
tells speakers apart. It is a process of its own: the file may be damaged, and
the process that records must not suffer from it.
"""

from __future__ import annotations

import json
import os
import sys
import traceback
from pathlib import Path

import numpy as np

from .common import TARGET_RATE, log, write_json_atomic
from .recorder import PEAK_BLOCK, PEAKS_PER_SECOND

# Only containers that hold their own sound. Playlists and the like, which
# name other files or addresses, are not opened.
FORMATS = (
    "aac,ac3,aiff,amr,ape,asf,avi,caf,dsf,eac3,flac,flv,matroska,webm,mov,mp4,m4a,3gp,mp3,mpeg,mpegts,ogg,w64,wav,wv"
)


def _no_other_file(*_args, **_kwargs):
    raise PermissionError("A sound file may not open another file.")


def convert(source: Path, folder: Path) -> dict:
    import av
    import soundfile as sf

    folder.mkdir(parents=True, exist_ok=True)
    tmp = folder / "system.importing.flac"
    peaks: list[int] = []
    rest = np.zeros(0, dtype=np.int16)
    frames = damaged = 0
    handle = None
    try:
        try:
            # Opened here and handed over, so that every file the decoder itself
            # asks for is another one, and is refused.
            handle = source.open("rb")
            container = av.open(
                handle,
                container_options={"format_whitelist": FORMATS},
                io_open=_no_other_file,
                metadata_errors="replace",
            )
        except (av.error.FFmpegError, PermissionError) as error:
            log(f"import: {error}")
            raise ValueError(
                "nottee cannot read this file. It takes sound and video files such as MP3, M4A, WAV, FLAC, OGG, MP4, MKV and WebM."
            ) from error
        with container, sf.SoundFile(str(tmp), "w", TARGET_RATE, 1, format="FLAC", subtype="PCM_16") as out:
            if not container.streams.audio:
                raise ValueError("There is no sound in this file.")
            stream = container.streams.audio[0]
            resampler = av.AudioResampler(format="s16", layout="mono", rate=TARGET_RATE)

            def take(frame) -> None:
                nonlocal rest, frames
                for piece in resampler.resample(frame):
                    data = piece.to_ndarray().reshape(-1)
                    out.write(data)
                    frames += len(data)
                    rest = np.concatenate([rest, data])
                    whole = len(rest) // PEAK_BLOCK * PEAK_BLOCK
                    if whole:
                        blocks = np.abs(rest[:whole].astype(np.int32)).reshape(-1, PEAK_BLOCK).max(axis=1)
                        peaks.extend(min(255, int(v) >> 7) for v in blocks)
                        rest = rest[whole:]

            packets = container.demux(stream)
            while True:
                try:
                    packet = next(packets)
                except StopIteration:
                    break
                except av.error.FFmpegError as error:
                    # The file ends in the middle: what was read is kept.
                    log(f"import: the file breaks off: {error}")
                    damaged += 1
                    break
                try:
                    for frame in packet.decode():
                        take(frame)
                except av.error.InvalidDataError:
                    damaged += 1
            if frames:
                take(None)
        if frames < TARGET_RATE // 2:
            raise ValueError("There is no sound in this file.")
        os.replace(tmp, folder / "system.flac")
    finally:
        if handle:
            handle.close()
        tmp.unlink(missing_ok=True)
    write_json_atomic(folder / "peaks.json", {"perSecond": PEAKS_PER_SECOND, "max": 255, "system": peaks})
    return {"ok": True, "durationMs": int(frames * 1000 / TARGET_RATE), "damaged": damaged}


def main() -> int:
    try:
        spec = json.loads(sys.stdin.buffer.read().decode("utf-8"))
        result = convert(Path(spec["file"]), Path(spec["dir"]))
    except Exception as error:
        log(traceback.format_exc())
        print(json.dumps({"ok": False, "error": str(error) or type(error).__name__}), flush=True)
        return 1
    print(json.dumps(result), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
