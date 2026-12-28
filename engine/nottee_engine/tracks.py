"""Writing, joining and cutting the files of a recording without loss.

Everything goes through in blocks, so a long meeting needs no more memory
than a short one. A FLAC file is read back and compared before anybody relies
on it. A track that was compressed to Opus is cut by copying its packets: it
is not decoded and encoded once more, which would cost quality, and it does
not become a FLAC file of seven times the size.
"""

from __future__ import annotations

import math
import zlib
from collections.abc import Iterable, Iterator
from pathlib import Path

import numpy as np

from .common import TARGET_RATE

PEAKS_PER_SECOND = 25
PEAK_BLOCK = TARGET_RATE // PEAKS_PER_SECOND
BLOCK = PEAK_BLOCK * 750  # 30 seconds

PACKET_S = 0.02  # libsndfile writes Opus in packets of this length
PACKET = 960  # the same in samples at 48 kHz, the clock of Opus
LEAD = 10  # packets in front of a cut that only bring the decoder up to speed


def peaks_of(data: np.ndarray) -> list[int]:
    """The waveform of a track: the loudest sample of each block, 0 to 255."""
    usable = (len(data) // PEAK_BLOCK) * PEAK_BLOCK
    if not usable:
        return []
    blocks = np.abs(data[:usable].astype(np.int32)).reshape(-1, PEAK_BLOCK).max(axis=1)
    return [int(v) >> 7 for v in blocks]


def read_blocks(path: Path, start: int = 0, frames: int | None = None) -> Iterator[np.ndarray]:
    """The samples of a whole file, or of a part of it, in blocks. Raises when
    the file is not a finished track or holds less than it says."""
    import soundfile as sf

    with sf.SoundFile(str(path)) as file:
        if file.samplerate != TARGET_RATE or file.channels != 1:
            raise ValueError(f"{path.name} is not a track of a recording")
        if file.frames <= 0:
            # Empty, or never closed: only the caller's careful way can tell.
            raise ValueError(f"{path.name} does not say how long it is")
        file.seek(min(start, file.frames))
        left = max(0, file.frames - start) if frames is None else min(frames, max(0, file.frames - start))
        while left > 0:
            data = file.read(min(BLOCK, left), dtype="int16")
            if not len(data):
                raise ValueError(f"{path.name} ends before it should")
            left -= len(data)
            yield data


def silence(frames: int) -> Iterator[np.ndarray]:
    while frames > 0:
        yield np.zeros(min(BLOCK, frames), dtype=np.int16)
        frames -= BLOCK


def check(path: Path) -> tuple[int, int, list[int]]:
    """Length, checksum and waveform of a file, read from the disk."""
    frames, crc, peaks = 0, 0, []
    rest = np.zeros(0, dtype=np.int16)
    for data in read_blocks(path):
        frames += len(data)
        crc = zlib.crc32(data.tobytes(), crc)
        whole = np.concatenate([rest, data]) if len(rest) else data
        usable = (len(whole) // PEAK_BLOCK) * PEAK_BLOCK
        peaks += peaks_of(whole)
        rest = whole[usable:]
    return frames, crc, peaks


def write_flac(path: Path, blocks: Iterable[np.ndarray], level: float | None = None) -> tuple[int, list[int]]:
    """Write a track and prove that it holds what was written. Answers its
    length and its waveform."""
    import soundfile as sf

    more = {} if level is None else {"compression_level": level}
    frames, crc = 0, 0
    with sf.SoundFile(str(path), "w", TARGET_RATE, 1, format="FLAC", subtype="PCM_16", **more) as file:
        for data in blocks:
            file.write(data)
            frames += len(data)
            crc = zlib.crc32(data.tobytes(), crc)
    got_frames, got_crc, peaks = check(path)
    if (got_frames, got_crc) != (frames, crc):
        raise RuntimeError(f"{path.name} does not hold what was written")
    return frames, peaks


def cut_opus(source: Path, target: Path, start: float, end: float) -> None:
    """Copy the packets between two times into a file of their own. Raises
    ValueError when the file is not made of packets of one length."""
    import av

    first, last = round(start / PACKET_S), math.ceil(end / PACKET_S - 1e-6)
    lead = min(LEAD, first)
    with av.open(str(source), format="ogg") as reader, av.open(str(target), "w", format="ogg") as writer:
        stream = reader.streams.audio[0]
        header = bytearray(stream.codec_context.extradata or b"")
        if header[:8] != b"OpusHead":
            raise ValueError("not an Opus file")
        skip = int.from_bytes(header[10:12], "little")
        out = writer.add_stream_from_template(stream)
        # The header says how much a player leaves out at the start.
        header[10:12] = (skip + lead * PACKET).to_bytes(2, "little")
        out.codec_context.extradata = bytes(header)
        stop = last * PACKET + skip
        number, short = 0, False
        for packet in reader.demux(stream):
            if not packet.size:
                continue
            if short:
                raise ValueError("packets of different lengths")
            short = packet.duration != PACKET
            at, number = number, number + 1
            if at < first - lead:
                continue
            if at * PACKET >= stop:
                break
            packet.stream = out
            packet.pts = packet.dts = (at - first + lead) * PACKET - skip
            packet.duration = min(packet.duration, stop - at * PACKET)
            writer.mux(packet)
