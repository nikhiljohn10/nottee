"""Downloads the pinned packages of the nottee engine so that a download can
be paused, cut off and continued, and is not held back by one slow connection.

    python fetch_wheels.py <folder> requirements-tools.txt requirements.txt requirements-gpu.txt

pip downloads one file over one connection and starts a file again from zero
when it is interrupted. The two largest files here are several hundred
megabytes each, and on some networks one connection to the package server is
slow however fast the line is (measured on the owner's PC on 24 December
2026: 80 kB/s on a 34 Mbit/s line).

This script fetches the same files pip would pick. pypi.org says which files
those are, how large they are and what their SHA-256 is. Each file is cut
into pieces of 8 MB that are downloaded several at a time, each piece into
its own file "<name>.part.<number>" in <folder>. A run that was cut off
leaves its pieces; the next run asks only for what is missing of each. When
all pieces of a file are there they are joined and checked against the
SHA-256 from pypi.org, and only then the file gets its real name. So a file
with its real name is whole and is what pypi.org published, wherever its
bytes came from. setup.cmd then installs from <folder> without the network.

The bytes come from files.pythonhosted.org, the server pypi.org points to.
If the environment variable NOTTEE_PACKAGE_MIRROR holds the address of a
mirror of that server (up to and including ".../packages/"), they are asked
from there first and from the official server if the mirror fails. The owner
switches that on in the nottee window; it is never on by itself. A mirror
sees this computer's address and which files are fetched. It cannot change a
file unnoticed, because of the check above.

A package that is already installed in this environment at the pinned
version is skipped, so repairing a working install downloads nothing.

It prints lines for a person, and lines "PROGRESS <bytes done> <bytes in all>"
that the nottee window turns into its progress bar, speed and time left.
It needs only Python's standard library and the "packaging" copy inside pip.
Exit code 0: every file is in <folder>. Anything else: setup.cmd falls back
to letting pip download in its usual way.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from importlib import metadata
from pathlib import Path

from pip._vendor.packaging.tags import sys_tags
from pip._vendor.packaging.utils import canonicalize_name, parse_wheel_filename

INDEX = "https://pypi.org/pypi/{name}/{version}/json"
OFFICIAL = "https://files.pythonhosted.org/packages/"
AGENT = "nottee-setup"
PIECE = 8 * 1024 * 1024
BLOCK = 64 * 1024
TRIES = 8
CONNECTIONS = 16  # to the official server, where one connection can be slow
MIRROR_CONNECTIONS = 4  # a mirror is asked more gently


def say(text: str) -> None:
    print(text, flush=True)


PIN = re.compile(r"([A-Za-z0-9_.-]+)\s*==\s*([A-Za-z0-9_.!+-]+)(?:\s+--hash=sha256:([0-9a-f]{64}))?")


def pins(files: list[str]) -> list[tuple[str, str, str]]:
    """(name, version, SHA-256 of the one file that may be installed). The
    checksum is written next to the version in the requirement files, so the
    file is fixed by this project and not by what the package server says
    on the day of the download."""
    found = []
    for name in files:
        for raw in Path(name).read_text(encoding="utf-8").splitlines():
            line = raw.split("#", 1)[0].strip()
            match = PIN.fullmatch(line)
            if match:
                found.append((match.group(1), match.group(2), match.group(3) or ""))
            elif line:
                raise SystemExit(f"fetch_wheels: cannot read this line of {name}: {raw!r}")
    return found


def write_pins(files: list[str]) -> int:
    """`fetch_wheels.py --pin <files>`: writes into each requirement file the
    checksum of the wheel this Python would get. Run it with the engine's
    Python 3.11 after changing a version, and look at the difference."""
    for name in files:
        path = Path(name)
        text = path.read_bytes().decode("utf-8")
        newline = "\r\n" if "\r\n" in text else "\n"
        out = []
        for raw in text.splitlines():
            code, mark, comment = raw.partition("#")
            match = PIN.fullmatch(code.strip())
            if not match:
                out.append(raw)
                continue
            item = best_wheel(match.group(1), match.group(2))
            line = f"{match.group(1)}=={match.group(2)} --hash=sha256:{item['sha256']}"
            out.append(line + (f"  {mark}{comment}" if mark else ""))
            say(f"{match.group(1)}=={match.group(2)}  {item['name']}")
        path.write_bytes((newline.join(out) + newline).encode("utf-8"))
    return 0


def installed(name: str, version: str) -> bool:
    try:
        return metadata.version(name) == version
    except metadata.PackageNotFoundError:
        return False


def open_url(url: str, first: int | None = None, last: int | None = None):
    headers = {"User-Agent": AGENT}
    if first is not None:
        headers["Range"] = f"bytes={first}-{last}"
    return urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=30)


def best_wheel(name: str, version: str, pinned: str = "") -> dict:
    """The wheel pip would choose for this Python: the first of its tags, in
    its order of preference, that one of the published files carries. With a
    pinned checksum it is the file that has that checksum and no other."""
    with open_url(INDEX.format(name=canonicalize_name(name), version=version)) as answer:
        files = json.load(answer)["urls"]
    if pinned:
        for item in files:
            if item.get("packagetype") == "bdist_wheel" and item["digests"]["sha256"] == pinned:
                return checked(
                    {"name": item["filename"], "url": item["url"], "size": int(item["size"]), "sha256": pinned}
                )
        raise RuntimeError(f"pypi.org has no file of {name} {version} with the checksum this project pins")
    rank = {tag: place for place, tag in enumerate(sys_tags())}
    best = None
    for item in files:
        if item.get("packagetype") != "bdist_wheel" or item.get("yanked"):
            continue
        try:
            tags = parse_wheel_filename(item["filename"])[3]
        except Exception:
            continue
        places = [rank[tag] for tag in tags if tag in rank]
        if places and (best is None or min(places) < best[0]):
            best = (min(places), item)
    if best is None:
        raise RuntimeError(f"pypi.org has no file of {name} {version} for this Python")
    item = best[1]
    return checked(
        {"name": item["filename"], "url": item["url"], "size": int(item["size"]), "sha256": item["digests"]["sha256"]}
    )


def checked(item: dict) -> dict:
    """The file's name is used as a path inside the folder: it must be a
    plain wheel name, whoever sent it."""
    name = str(item.get("name") or "")
    if name != Path(name).name or not re.fullmatch(r"[A-Za-z0-9._+-]+\.whl", name):
        raise RuntimeError(f"not a file name of a package: {name!r}")
    return item


def intact(item: dict, folder: Path) -> bool:
    """Whether the file that is already there is the one pypi.org published.
    A file with the right name alone proves nothing: it is hashed again."""
    path = folder / item["name"]
    if not path.is_file():
        return False
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    if path.stat().st_size == item["size"] and digest.hexdigest() == item["sha256"]:
        return True
    say(f"      {item['name']} in the folder is not the published file; downloading it again.")
    path.unlink()
    return False


def which_files(wanted: list[tuple[str, str, str]], folder: Path) -> list[dict]:
    """What pypi.org says about each package. The answers are kept in
    index.json, so continuing a download does not ask again."""
    cache_file = folder / "index.json"
    try:
        cache = json.loads(cache_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        cache = {}
    # An answer kept from before counts only when it names the pinned file.
    missing = [
        pin
        for pin in wanted
        if not isinstance(cache.get(f"{pin[0]}=={pin[1]}"), dict)
        or (pin[2] and cache[f"{pin[0]}=={pin[1]}"].get("sha256") != pin[2])
    ]
    if missing:
        say(f"      Asking pypi.org which files are needed ({len(missing)} package(s)) ...")

        def ask(pin: tuple[str, str, str]) -> dict:
            problem: Exception | None = None
            for attempt in range(1, 5):
                try:
                    return best_wheel(*pin)
                except (OSError, urllib.error.URLError, KeyError, ValueError) as error:
                    problem = error
                    time.sleep(2 * attempt)
            raise RuntimeError(f"pypi.org did not answer for {pin[0]} {pin[1]}: {problem}")

        with ThreadPoolExecutor(max_workers=8) as pool:
            for pin, item in zip(missing, pool.map(ask, missing), strict=True):
                cache[f"{pin[0]}=={pin[1]}"] = item
        cache_file.write_text(json.dumps(cache, indent=1), encoding="utf-8")
    return [checked(cache[f"{name}=={version}"]) for name, version, _ in wanted]


class Meter:
    """Bytes on disk of all the bytes there are, counted by every worker."""

    def __init__(self, total: int) -> None:
        self.total = total
        self.done = 0
        self.lock = threading.Lock()

    def add(self, count: int) -> None:
        with self.lock:
            self.done += count

    def show(self) -> None:
        say(f"PROGRESS {self.done} {self.total}")


def pieces_of(item: dict) -> list[tuple[int, int]]:
    """(first byte, length) of each piece."""
    return [(start, min(PIECE, item["size"] - start)) for start in range(0, item["size"], PIECE)] or [(0, 0)]


def piece_path(folder: Path, item: dict, number: int) -> Path:
    return folder / f"{item['name']}.part.{number}"


def fetch_piece(
    item: dict,
    number: int,
    start: int,
    length: int,
    folder: Path,
    sources: list[str],
    meter: Meter,
    stop: threading.Event,
) -> None:
    path = piece_path(folder, item, number)
    tail = item.get("tail") or item["url"].split("/packages/", 1)[1]
    problem: Exception | None = None
    for attempt in range(1, TRIES + 1):
        if stop.is_set():
            return
        have = path.stat().st_size if path.exists() else 0
        if have > length:  # not a piece of this file: start it again
            meter.add(-length)
            path.unlink()
            have = 0
        if have == length:
            path.touch()
            return
        # The mirror first; after two failures of this piece, the official server.
        base = sources[0] if attempt <= 2 else sources[-1]
        try:
            with open_url(base + tail, start + have, start + length - 1) as answer:
                if answer.status != 206:
                    raise OSError(f"the server sent the whole file instead of a part (status {answer.status})")
                with path.open("ab") as out:
                    while not stop.is_set():
                        block = answer.read(BLOCK)
                        if not block:
                            break
                        out.write(block)
                        meter.add(len(block))
            if stop.is_set() or path.stat().st_size == length:
                return
            raise OSError("the connection ended before the piece was complete")
        except (OSError, urllib.error.URLError) as error:
            problem = error
            time.sleep(min(15, 1.5 * attempt))
    raise RuntimeError(f"a part of {item['name']} could not be downloaded: {problem}")


def join(item: dict, folder: Path) -> None:
    """All pieces are there: make the file, check it, give it its name."""
    whole = folder / (item["name"] + ".part")
    digest = hashlib.sha256()
    count = len(pieces_of(item))
    with whole.open("wb") as out:
        for number in range(count):
            with piece_path(folder, item, number).open("rb") as piece:
                for block in iter(lambda: piece.read(1024 * 1024), b""):
                    digest.update(block)
                    out.write(block)
    if whole.stat().st_size != item["size"] or digest.hexdigest() != item["sha256"]:
        whole.unlink()
        for number in range(count):
            piece_path(folder, item, number).unlink(missing_ok=True)
        raise RuntimeError(
            f"{item['name']} does not match its published checksum and was thrown away. Start the download again."
        )
    whole.replace(folder / item["name"])
    for number in range(count):
        piece_path(folder, item, number).unlink(missing_ok=True)


def main() -> int:
    if len(sys.argv) >= 3 and sys.argv[1] == "--pin":
        return write_pins(sys.argv[2:])
    if len(sys.argv) < 3:
        say(__doc__)
        return 2
    folder = Path(sys.argv[1])
    folder.mkdir(parents=True, exist_ok=True)
    wanted = [pin for pin in pins(sys.argv[2:]) if not installed(pin[0], pin[1])]
    if not wanted:
        say("      Every package is already installed.")
        return 0
    items = which_files(wanted, folder)

    mirror = (os.environ.get("NOTTEE_PACKAGE_MIRROR") or "").strip()
    if mirror and not re.fullmatch(r"https://[A-Za-z0-9.-]+(/[A-Za-z0-9._~-]+)*/packages/", mirror):
        say("      The mirror address is not of the form https://.../packages/ and is not used.")
        mirror = ""
    sources = [mirror, OFFICIAL] if mirror else [OFFICIAL]
    connections = MIRROR_CONNECTIONS if mirror else CONNECTIONS

    names = {item["name"] for item in items}
    for old in folder.iterdir():
        # Files of other versions and whole-file parts of an earlier setup.
        base = re.sub(r"\.part\.\d+$", "", old.name)
        if old.name != "index.json" and base not in names:
            old.unlink()

    todo = [item for item in items if not intact(item, folder)]
    meter = Meter(sum(item["size"] for item in items))
    meter.done = sum(item["size"] for item in items if item not in todo)
    work = []
    for item in todo:
        for number, (start, length) in enumerate(pieces_of(item)):
            path = piece_path(folder, item, number)
            have = min(path.stat().st_size, length) if path.exists() else 0
            meter.done += have
            work.append((item, number, start, length))
    left = meter.total - meter.done
    say(f"      {len(items)} file(s), {meter.total / 1e6:.0f} MB in all; {left / 1e6:.0f} MB still to download.")
    say(f"      Downloading from {sources[0].split('/')[2]} over {connections} connections at a time.")
    meter.show()

    stop = threading.Event()
    waiting = {id(item): len(pieces_of(item)) for item in todo}
    # Small files first, so most packages are complete early; the pieces of
    # the large ones then fill all connections.
    work.sort(key=lambda entry: (entry[0]["size"], entry[0]["name"], entry[1]))
    try:
        with ThreadPoolExecutor(max_workers=connections) as pool:
            jobs = {
                pool.submit(fetch_piece, item, number, start, length, folder, sources, meter, stop): item
                for item, number, start, length in work
            }
            pending = set(jobs)
            while pending:
                finished = {job for job in pending if job.done()}
                for job in finished:
                    job.result()  # raises what the piece raised
                    item = jobs[job]
                    waiting[id(item)] -= 1
                    if waiting[id(item)] == 0:
                        join(item, folder)
                pending -= finished
                meter.show()
                if pending:
                    time.sleep(0.5)
    except BaseException:
        stop.set()
        raise
    meter.show()
    say("      All files are downloaded and checked.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
    except Exception as error:  # the caller falls back to pip's own download
        say(f"      The download could not be completed: {error}")
        sys.exit(1)
