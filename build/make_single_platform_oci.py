#!/usr/bin/env python3
"""Select one platform from a multi-platform OCI layout without rebuilding it."""

from __future__ import annotations

import argparse
import json
import os
import shutil
from pathlib import Path


def blob_path(layout: Path, digest: str) -> Path:
    algorithm, value = digest.split(":", 1)
    if algorithm != "sha256":
        raise ValueError(f"unsupported digest: {digest}")
    return layout / "blobs" / algorithm / value


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("platform")
    args = parser.parse_args()

    source = args.source.resolve()
    destination = args.destination.resolve()
    if destination.exists():
        raise FileExistsError(destination)

    root = json.loads((source / "index.json").read_text(encoding="utf-8"))
    if len(root.get("manifests", [])) != 1:
        raise ValueError("expected exactly one root descriptor")
    root_descriptor = root["manifests"][0]
    image_index = json.loads(
        blob_path(source, root_descriptor["digest"]).read_text(encoding="utf-8")
    )
    os_name, architecture = args.platform.split("/", 1)
    selected = [
        descriptor
        for descriptor in image_index.get("manifests", [])
        if descriptor.get("platform", {}).get("os") == os_name
        and descriptor.get("platform", {}).get("architecture") == architecture
    ]
    if len(selected) != 1:
        raise ValueError(f"expected one manifest for {args.platform}, got {len(selected)}")

    shutil.copytree(source, destination, copy_function=os.link)
    # index.json must be detached from the hard-linked source before replacing it.
    (destination / "index.json").unlink()
    descriptor = dict(selected[0])
    descriptor["annotations"] = dict(root_descriptor.get("annotations", {}))
    single_index = {
        "schemaVersion": 2,
        "mediaType": "application/vnd.oci.image.index.v1+json",
        "manifests": [descriptor],
    }
    (destination / "index.json").write_text(
        json.dumps(single_index, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
