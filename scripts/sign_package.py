#!/usr/bin/env python3
"""Add or replace signature.ed25519 in an existing .mspkg without extraction."""

from __future__ import annotations

import argparse
import base64
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path, PurePosixPath

FIXED_ZIP_TIME = (2026, 8, 15, 0, 0, 0)


def safe_name(name: str) -> bool:
    path = PurePosixPath(name)
    return not path.is_absolute() and ".." not in path.parts and "\\" not in name


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("package", type=Path)
    parser.add_argument("--key", type=Path, required=True)
    args = parser.parse_args()
    package = args.package.resolve()
    key = args.key.resolve()
    if not package.is_file() or not key.is_file():
        parser.error("Paczka i klucz musza istniec.")
    openssl = shutil.which("openssl")
    if not openssl:
        parser.error("Brak openssl.")

    with zipfile.ZipFile(package, "r") as archive:
        if any(not safe_name(name) for name in archive.namelist()):
            parser.error("Paczka zawiera niebezpieczna sciezke.")
        entries = {
            name: archive.read(name)
            for name in archive.namelist()
            if not name.endswith("/")
        }
    checksums = entries.get("checksums.sha256")
    if checksums is None:
        parser.error("Brak checksums.sha256.")

    with tempfile.TemporaryDirectory(prefix="imou-sign-") as temp:
        source = Path(temp) / "checksums.sha256"
        signature = Path(temp) / "signature.ed25519"
        source.write_bytes(checksums)
        result = subprocess.run(  # noqa: S603 - executable resolved from trusted PATH
            [
                openssl,
                "pkeyutl",
                "-sign",
                "-rawin",
                "-inkey",
                str(key),
                "-in",
                str(source),
                "-out",
                str(signature),
            ],
            check=False,
            text=True,
            capture_output=True,
        )
        if result.returncode:
            parser.error(f"Podpis nie powiodl sie: {result.stderr.strip()}")
        raw_signature = signature.read_bytes()
        if len(raw_signature) != 64:
            parser.error("Podpis Ed25519 ma niepoprawny rozmiar.")
        entries["signature.ed25519"] = base64.b64encode(raw_signature) + b"\n"

    temporary = package.with_suffix(package.suffix + ".tmp")
    with zipfile.ZipFile(
        temporary, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9
    ) as archive:
        for name, payload in sorted(entries.items()):
            info = zipfile.ZipInfo(name, FIXED_ZIP_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            archive.writestr(info, payload)
    temporary.replace(package)
    print(f"SIGNED: {package}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
