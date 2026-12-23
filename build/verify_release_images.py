#!/usr/bin/env python3
"""Verify offline OCI release archives without loading or executing them."""

from __future__ import annotations

import hashlib
import io
import json
import sys
import tarfile
from pathlib import Path, PurePosixPath

FORBIDDEN_LAYER_NAMES = (
    ".backup",
    ".env",
    ".secrets",
    "cameras.enc.json",
    "configfileexport",
    "master_key",
    "service_token",
    "settings_access_key",
)


def verify(
    path: Path,
    expected_name: str,
    expected_tag: str,
    expected_user: str | None = None,
    expected_version: str | None = None,
) -> dict[str, object]:
    with tarfile.open(path, "r:") as archive:
        members = archive.getmembers()
        for member in members:
            parts = PurePosixPath(member.name).parts
            if member.issym() or member.islnk() or member.name.startswith("/") or ".." in parts:
                raise ValueError(f"unsafe OCI member in {path.name}: {member.name}")

        raw: dict[str, bytes] = {}
        for member in members:
            if not member.isfile():
                continue
            handle = archive.extractfile(member)
            if handle is None:
                raise ValueError(f"unreadable OCI member in {path.name}: {member.name}")
            raw[member.name] = handle.read()

    if json.loads(raw["oci-layout"])["imageLayoutVersion"] != "1.0.0":
        raise ValueError(f"invalid OCI layout version: {path.name}")

    for name, payload in raw.items():
        if not name.startswith("blobs/sha256/"):
            continue
        expected = name.rsplit("/", 1)[-1]
        actual = hashlib.sha256(payload).hexdigest()
        if actual != expected:
            raise ValueError(f"blob checksum mismatch in {path.name}: {expected}")

    root = json.loads(raw["index.json"])
    if root.get("schemaVersion") != 2 or len(root.get("manifests", [])) != 1:
        raise ValueError(f"unexpected root OCI index: {path.name}")
    root_descriptor = root["manifests"][0]
    annotations = root_descriptor.get("annotations", {})
    name = annotations.get("io.containerd.image.name")
    tag = annotations.get("org.opencontainers.image.ref.name")
    if name != expected_name or tag != expected_tag:
        raise ValueError(f"unexpected image reference in {path.name}: {name!r} ({tag!r})")

    def descriptor_payload(descriptor: dict[str, object]) -> bytes:
        digest = str(descriptor["digest"])
        algorithm, value = digest.split(":", 1)
        if algorithm != "sha256":
            raise ValueError(f"unsupported digest in {path.name}: {digest}")
        payload = raw[f"blobs/sha256/{value}"]
        if int(descriptor["size"]) != len(payload):
            raise ValueError(f"descriptor size mismatch in {path.name}: {digest}")
        return payload

    image_index = json.loads(descriptor_payload(root_descriptor))
    manifests = image_index.get("manifests", [])
    platforms = {
        f"{item.get('platform', {}).get('os')}/{item.get('platform', {}).get('architecture')}"
        for item in manifests
    }
    if platforms != {"linux/amd64", "linux/arm64"} or len(manifests) != 2:
        raise ValueError(f"unexpected platforms in {path.name}: {sorted(platforms)}")

    configs: list[dict[str, object]] = []
    layer_count = 0
    for manifest_descriptor in manifests:
        manifest = json.loads(descriptor_payload(manifest_descriptor))
        config = json.loads(descriptor_payload(manifest["config"]))
        configs.append(config)
        if expected_user is not None and config.get("config", {}).get("User") != expected_user:
            raise ValueError(f"unexpected runtime user in {path.name}")
        if expected_version is not None:
            image_config = config.get("config", {})
            labels = image_config.get("Labels", {})
            env = image_config.get("Env", [])
            if labels.get("org.opencontainers.image.version") != expected_version:
                raise ValueError(f"unexpected version label in {path.name}")
            if f"APP_VERSION={expected_version}" not in env:
                raise ValueError(f"unexpected APP_VERSION environment in {path.name}")
        for layer in manifest.get("layers", []):
            layer_blob = descriptor_payload(layer)
            layer_count += 1
            with tarfile.open(fileobj=io.BytesIO(layer_blob), mode="r:*") as layer_archive:
                for member in layer_archive.getmembers():
                    lowered = member.name.casefold()
                    if any(token in lowered for token in FORBIDDEN_LAYER_NAMES):
                        raise ValueError(f"forbidden path in {path.name} layer: {member.name}")

    return {
        "archive": path.name,
        "reference": name,
        "platforms": sorted(platforms),
        "manifests": len(manifests),
        "layersChecked": layer_count,
        "bytes": path.stat().st_size,
        "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
    }


def main() -> int:
    base = Path("build/release-images-0.5.0")
    results = [
        verify(
            base / "imou-camera-viewer-0.5.0.oci.tar",
            "docker.io/library/imou-camera-viewer:0.5.0",
            "0.5.0",
            "10001:10001",
            "0.5.0",
        ),
        verify(
            base / "mediamtx-1.20.0.oci.tar",
            "docker.io/library/imou-camera-viewer-mediamtx:1.20.0",
            "1.20.0",
        ),
    ]
    print(json.dumps({"status": "ok", "images": results}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
