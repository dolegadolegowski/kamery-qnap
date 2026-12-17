#!/usr/bin/env python3
"""Point an extracted multi-platform OCI layout at one platform for local SBOM tools."""

from __future__ import annotations

import json
import sys
from pathlib import Path


def main() -> int:
    layout = Path(sys.argv[1])
    architecture = sys.argv[2]
    candidates: list[dict[str, object]] = []
    for blob in (layout / "blobs" / "sha256").iterdir():
        try:
            payload = json.loads(blob.read_text(encoding="utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            continue
        if payload.get("mediaType") != "application/vnd.oci.image.index.v1+json":
            continue
        manifests = payload.get("manifests")
        if (
            isinstance(manifests, list)
            and len(manifests) == 2
            and all(isinstance(item, dict) and item.get("platform") for item in manifests)
        ):
            candidates.append(payload)
    if len(candidates) != 1:
        raise ValueError(f"Expected one platform index, found {len(candidates)}")
    matches = [
        item
        for item in candidates[0]["manifests"]
        if item.get("platform", {}).get("os") == "linux"
        and item.get("platform", {}).get("architecture") == architecture
    ]
    if len(matches) != 1:
        raise ValueError(f"Expected one linux/{architecture} manifest")
    descriptor = dict(matches[0])
    descriptor["annotations"] = {
        "io.containerd.image.name": f"docker.io/library/sbom-{architecture}:local",
        "org.opencontainers.image.ref.name": "local",
    }
    root = {
        "schemaVersion": 2,
        "mediaType": "application/vnd.oci.image.index.v1+json",
        "manifests": [descriptor],
    }
    (layout / "index.json").write_text(json.dumps(root, separators=(",", ":")), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
