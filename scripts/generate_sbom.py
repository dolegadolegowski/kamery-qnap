#!/usr/bin/env python3
"""Generate a deterministic source/package SPDX 2.3 SBOM without network access."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INCLUDED_ROOT_FILES = {
    ".dockerignore",
    ".env.example",
    ".gitignore",
    "AGENTS.md",
    "Dockerfile",
    "Makefile",
    "README.md",
    "compose.yaml",
    "pyproject.toml",
}
INCLUDED_DIRS = ("backend", "frontend", "platform", "scripts", "docs")
EXCLUDED_PARTS = {
    ".git",
    ".secrets",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    "node_modules",
    "dist",
    "build",
    "coverage",
}
EXCLUDED_SUFFIXES = {".backup", ".key", ".pem", ".log", ".pyc"}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def source_files(root: Path) -> list[Path]:
    result: list[Path] = []
    for name in sorted(INCLUDED_ROOT_FILES):
        path = root / name
        if path.is_file():
            result.append(path)
    for directory in INCLUDED_DIRS:
        base = root / directory
        if not base.is_dir():
            continue
        for path in sorted(base.rglob("*")):
            relative = path.relative_to(root)
            if not path.is_file() or set(relative.parts) & EXCLUDED_PARTS:
                continue
            if path.suffix.lower() in EXCLUDED_SUFFIXES or path.is_symlink():
                continue
            result.append(path)
    return result


def build_sbom(root: Path, version: str) -> dict[str, object]:
    files = source_files(root)
    seed = "\n".join(f"{path.relative_to(root)}:{sha256(path)}" for path in files)
    namespace = hashlib.sha256(seed.encode("utf-8")).hexdigest()
    spdx_files: list[dict[str, object]] = []
    relationships: list[dict[str, str]] = []
    for index, path in enumerate(files, start=1):
        spdx_id = f"SPDXRef-File-{index}"
        spdx_files.append(
            {
                "SPDXID": spdx_id,
                "fileName": str(path.relative_to(root)),
                "checksums": [{"algorithm": "SHA256", "checksumValue": sha256(path)}],
                "licenseConcluded": "NOASSERTION",
                "copyrightText": "NOASSERTION",
            }
        )
        relationships.append(
            {
                "spdxElementId": "SPDXRef-Package-imou-camera-viewer",
                "relationshipType": "CONTAINS",
                "relatedSpdxElement": spdx_id,
            }
        )
    return {
        "spdxVersion": "SPDX-2.3",
        "dataLicense": "CC0-1.0",
        "SPDXID": "SPDXRef-DOCUMENT",
        "name": f"imou-camera-viewer-{version}",
        "documentNamespace": f"https://spdx.invalid/imou-camera-viewer/{version}/{namespace}",
        "creationInfo": {
            "created": "2026-08-15T00:00:00Z",
            "creators": ["Tool: scripts/generate_sbom.py"],
        },
        "packages": [
            {
                "name": "imou-camera-viewer",
                "SPDXID": "SPDXRef-Package-imou-camera-viewer",
                "versionInfo": version,
                "downloadLocation": "NOASSERTION",
                "filesAnalyzed": True,
                "licenseConcluded": "NOASSERTION",
                "licenseDeclared": "NOASSERTION",
                "copyrightText": "NOASSERTION",
            }
        ],
        "files": spdx_files,
        "relationships": relationships,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--version", default="0.5.0")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    output = args.output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    document = json.dumps(
        build_sbom(args.root.resolve(), args.version), ensure_ascii=False, indent=2
    )
    output.write_text(
        document + "\n",
        encoding="utf-8",
    )
    print(f"SBOM: {output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
