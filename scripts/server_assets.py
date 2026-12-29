"""An archive of the game's buildings, in packs, served by /v1/server-assets.

    server_assets.py DIR publish PACK VERSION FOLDER TEXT   add a version of a pack
    server_assets.py DIR key SERVER FILE                    write a new key for a server to FILE
    server_assets.py DIR revoke SERVER                      take a server's key away
    server_assets.py DIR list                               the packs and the servers with a key
"""

import gzip
import hashlib
import io
import json
import os
import re
import secrets
import sys
import tarfile
from pathlib import Path

NAME = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")


def write(path, data):
    part = path.with_name(path.name + ".part")
    part.write_bytes(data)
    os.replace(part, path)


def packed(folder):
    """The same files always make the same bytes."""
    tar = io.BytesIO()
    files = sorted(p for p in folder.rglob("*") if p.is_file())
    if not files:
        sys.exit(f"{folder} holds no files")
    with tarfile.open(fileobj=tar, mode="w", format=tarfile.PAX_FORMAT) as out:
        for path in files:
            info = tarfile.TarInfo(path.relative_to(folder).as_posix())
            info.size = path.stat().st_size
            info.mode = 0o644
            with path.open("rb") as data:
                out.addfile(info, data)
    return gzip.compress(tar.getvalue(), 9, mtime=0), len(files)


def servers(root):
    path = root / "keys"
    text = path.read_text() if path.exists() else ""
    return dict(line.split(" ", 1) for line in text.splitlines() if " " in line)


def keep(root, held):
    write(root / "keys", "".join(f"{name} {sha}\n" for name, sha in sorted(held.items())).encode())


def plain(name):
    if not NAME.fullmatch(name):
        sys.exit(f"{name!r}: lower case letters, digits, dots, - and _ only")
    return name


def main(argv):
    root = Path(argv[0])
    index = root / "index.json"
    packs = json.loads(index.read_text())["packs"] if index.exists() else []
    match argv[1:]:
        case ["publish", pack, version, folder, text]:
            data, count = packed(Path(folder))
            path = root / plain(pack) / f"{plain(version)}.tar.gz"
            if path.exists() and path.read_bytes() != data:
                sys.exit(f"{pack} {version} is already out with other content; give it a new version")
            path.parent.mkdir(parents=True, exist_ok=True)
            write(path, data)
            row = {
                "name": pack,
                "version": version,
                "size": len(data),
                "sha256": hashlib.sha256(data).hexdigest(),
                "files": count,
                "description": text,
            }
            packs = sorted([p for p in packs if p["name"] != pack] + [row], key=lambda p: p["name"])
            write(index, json.dumps({"packs": packs}, indent=1).encode())
            print(f"{pack} {version}: {count} files, {len(data)} bytes")
        case ["key", server, file]:
            key = secrets.token_urlsafe(32)
            out = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(out, "w") as f:
                f.write(key + "\n")
            held = servers(root)
            held[plain(server)] = hashlib.sha256(key.encode()).hexdigest()
            keep(root, held)
            print(f"the key of {server} is in {file}")
        case ["revoke", server]:
            held = servers(root)
            if held.pop(server, None) is None:
                sys.exit(f"{server} has no key")
            keep(root, held)
            print(f"{server} has no key any more")
        case ["list"]:
            for p in packs:
                print(f"{p['name']} {p['version']}: {p['files']} files, {p['size']} bytes")
            print("servers:", ", ".join(sorted(servers(root))) or "none")
        case _:
            sys.exit(__doc__)


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    main(sys.argv[1:])
