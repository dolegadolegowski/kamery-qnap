"""Rewrite a `docker image save` archive in the classic `docker save` layout.

Docker Desktop (containerd image store) saves images as an OCI layout: `index.json`,
`oci-layout` and gzip-compressed `blobs/sha256/*`, with no `repositories` file. QNAP
Container Station 3 refuses such files ("Invalid File Format"). The classic layout that
Docker wrote before version 25 loads on every Docker version:

    <layer id>/layer.tar   uncompressed layer
    <layer id>/VERSION     "1.0"
    <layer id>/json        legacy layer metadata
    <config sha256>.json   image configuration
    manifest.json          [{"Config", "RepoTags", "Layers"}]
    repositories           {"name": {"tag": "<top layer id>"}}

Usage: docker_legacy_archive.py SOURCE.tar OUTPUT.tar [REPO:TAG]
Layers are checked against the configuration's diff_ids, so a wrong archive never ships.
"""

from __future__ import annotations

import gzip
import hashlib
import io
import json
import shutil
import sys
import tarfile
import tempfile
from pathlib import Path

EPOCH = "1970-01-01T00:00:00Z"
CHUNK = 1 << 20


def _member(source: tarfile.TarFile, name: str) -> bytes:
    handle = source.extractfile(name)
    if handle is None:
        raise SystemExit(f"{name} missing in the source archive")
    return handle.read()


def _add_bytes(out: tarfile.TarFile, name: str, data: bytes, mode: int = 0o644) -> None:
    info = tarfile.TarInfo(name)
    info.size = len(data)
    info.mode = mode
    out.addfile(info, io.BytesIO(data))


def _add_dir(out: tarfile.TarFile, name: str) -> None:
    info = tarfile.TarInfo(name)
    info.type = tarfile.DIRTYPE
    info.mode = 0o755
    out.addfile(info)


def _uncompressed_layer(source: tarfile.TarFile, name: str, work: Path) -> tuple[Path, str]:
    """The layer as a plain tar file in `work`, with its sha256 (the diff_id)."""

    raw = source.extractfile(name)
    if raw is None:
        raise SystemExit(f"{name} missing in the source archive")
    head = raw.read(2)
    raw.seek(0)
    stream = gzip.GzipFile(fileobj=raw) if head == b"\x1f\x8b" else raw
    digest = hashlib.sha256()
    target = work / "layer.tar"
    with target.open("wb") as handle:
        while chunk := stream.read(CHUNK):
            digest.update(chunk)
            handle.write(chunk)
    return target, digest.hexdigest()


def convert(source_path: Path, output_path: Path, repo_tag: str | None) -> dict[str, object]:
    with tarfile.open(source_path, "r:") as source:
        manifest = json.loads(_member(source, "manifest.json"))
        if len(manifest) != 1:
            raise SystemExit("the source archive must hold exactly one image")
        entry = manifest[0]
        config_bytes = _member(source, entry["Config"])
        config = json.loads(config_bytes)
        diff_ids = [item.split(":", 1)[1] for item in config["rootfs"]["diff_ids"]]
        if len(diff_ids) != len(entry["Layers"]):
            raise SystemExit("layer count does not match the image configuration")
        # one or more REPO:TAG names (comma separated), e.g. the version and "stable"
        tags = repo_tag.split(",") if repo_tag else list(entry["RepoTags"][:1])
        repositories: dict[str, dict[str, str]] = {}
        for tag in tags:
            repo, _, version = tag.rpartition(":")
            if not repo or "/" in version:
                raise SystemExit(f"tag must be REPO:TAG, got {tag}")
        config_name = hashlib.sha256(config_bytes).hexdigest() + ".json"

        partial = output_path.with_suffix(output_path.suffix + ".part")
        layer_paths: list[str] = []
        parent = ""
        with (
            tempfile.TemporaryDirectory(dir=output_path.parent) as tmp,
            tarfile.open(partial, "w", format=tarfile.USTAR_FORMAT) as out,
        ):
            work = Path(tmp)
            for index, (name, expected) in enumerate(zip(entry["Layers"], diff_ids, strict=True)):
                layer_file, actual = _uncompressed_layer(source, name, work)
                if actual != expected:
                    raise SystemExit(f"layer {index} does not match diff_id {expected}")
                # legacy v1 ids: unique per position, chained like `docker save` did
                layer_id = hashlib.sha256(f"{parent} sha256:{expected}".encode()).hexdigest()
                legacy = {"id": layer_id, "created": config.get("created", EPOCH)}
                if parent:
                    legacy["parent"] = parent
                if index == len(diff_ids) - 1:
                    legacy.update(
                        {
                            key: config[key]
                            for key in ("architecture", "os", "config")
                            if key in config
                        }
                    )
                _add_dir(out, layer_id + "/")
                _add_bytes(out, f"{layer_id}/VERSION", b"1.0")
                _add_bytes(out, f"{layer_id}/json", json.dumps(legacy).encode())
                info = tarfile.TarInfo(f"{layer_id}/layer.tar")
                info.size = layer_file.stat().st_size
                info.mode = 0o644
                with layer_file.open("rb") as handle:
                    out.addfile(info, handle)
                layer_file.unlink()
                layer_paths.append(f"{layer_id}/layer.tar")
                parent = layer_id
            _add_bytes(out, config_name, config_bytes)
            new_manifest = [{"Config": config_name, "RepoTags": tags, "Layers": layer_paths}]
            _add_bytes(out, "manifest.json", json.dumps(new_manifest).encode())
            for tag in tags:
                repo, _, version = tag.rpartition(":")
                repositories.setdefault(repo, {})[version] = parent
            _add_bytes(out, "repositories", json.dumps(repositories).encode())
        shutil.move(partial, output_path)
    return {
        "tag": ",".join(tags),
        "layers": len(layer_paths),
        "architecture": config.get("architecture"),
        "os": config.get("os"),
    }


def main() -> None:
    if len(sys.argv) not in (3, 4):
        raise SystemExit(__doc__)
    source, output = Path(sys.argv[1]), Path(sys.argv[2])
    result = convert(source, output, sys.argv[3] if len(sys.argv) == 4 else None)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
