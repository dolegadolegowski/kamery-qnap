#!/usr/bin/env python3
"""Build a deterministic .mspkg ZIP bundle from the allow-listed platform files."""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import shutil
import string
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

from generate_sbom import build_sbom

ROOT = Path(__file__).resolve().parents[1]
SERVICE_ID = "imou-camera-viewer"
VERSION = "0.5.0"
PAYLOAD_FILES = (
    "manifest.yaml",
    "compose.yaml",
    "config.schema.json",
    "config.defaults.json",
    "icon.svg",
    "release-notes.md",
)
FIXED_ZIP_TIME = (2026, 8, 15, 0, 0, 0)
REQUIRED_ARCHITECTURES = frozenset({"linux/amd64", "linux/arm64"})
IMAGE_SPECS = (
    ("imou-camera-viewer", f"imou-camera-viewer:{VERSION}"),
    ("mediamtx", "imou-camera-viewer-mediamtx:1.20.0"),
)
IMAGE_ARCHIVE_SUFFIXES = frozenset({".tar", ".oci"})
OCI_REFERENCE_ANNOTATIONS = frozenset(
    {"io.containerd.image.name", "org.opencontainers.image.ref.name"}
)
MAX_OCI_JSON_BYTES = 4 * 1024 * 1024


@dataclass(frozen=True)
class OciArchiveMetadata:
    references: frozenset[str]
    architectures: frozenset[str]


def digest(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def safe_copy_images(source: Path, destination: Path) -> list[str]:
    archives: list[str] = []
    for path in sorted(source.rglob("*")):
        if not path.is_file() or path.is_symlink():
            continue
        relative = path.relative_to(source)
        if ".." in relative.parts or path.suffix.lower() not in {".tar", ".oci", ".json"}:
            raise ValueError(f"Niedozwolony plik obrazu: {relative}")
        target = destination / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, target)
        archives.append(str(PurePosixPath("images", *relative.parts)))
    return archives


def is_image_archive(path: str) -> bool:
    return PurePosixPath(path).suffix.lower() in IMAGE_ARCHIVE_SUFFIXES


def _safe_tar_name(name: str) -> str | None:
    if "\\" in name:
        return None
    path = PurePosixPath(name)
    if path.is_absolute() or ".." in path.parts:
        return None
    normalized = PurePosixPath(*(part for part in path.parts if part not in {"", "."}))
    return normalized.as_posix()


def _normalize_architecture(os_name: object, architecture: object) -> str | None:
    if not isinstance(os_name, str) or not isinstance(architecture, str):
        return None
    normalized_os = os_name.lower()
    normalized_arch = architecture.lower()
    normalized_arch = {"x86_64": "amd64", "aarch64": "arm64"}.get(
        normalized_arch, normalized_arch
    )
    if not normalized_os or not normalized_arch:
        return None
    return f"{normalized_os}/{normalized_arch}"


def inspect_oci_archive(path: Path) -> OciArchiveMetadata:
    """Read OCI metadata only; image layers are never extracted or loaded."""

    try:
        archive = tarfile.open(path, mode="r:*")
    except (OSError, tarfile.TarError) as exc:
        raise ValueError(f"Archiwum obrazu nie jest poprawnym OCI tar: {path.name}") from exc

    with archive:
        members: dict[str, tarfile.TarInfo] = {}
        for member in archive.getmembers():
            normalized = _safe_tar_name(member.name)
            if normalized is None:
                raise ValueError(f"Archiwum OCI zawiera niebezpieczna sciezke: {path.name}")
            if normalized in members:
                raise ValueError(f"Archiwum OCI zawiera zduplikowana sciezke: {path.name}")
            members[normalized] = member
        if "oci-layout" not in members or "index.json" not in members:
            raise ValueError(f"Archiwum nie zawiera ukladu OCI: {path.name}")

        documents: dict[str, dict[str, object]] = {}

        def read_document(name: str) -> dict[str, object]:
            cached = documents.get(name)
            if cached is not None:
                return cached
            member = members.get(name)
            if member is None or not member.isfile() or member.size > MAX_OCI_JSON_BYTES:
                raise ValueError(f"Brak lub zbyt duze metadane OCI w {path.name}: {name}")
            handle = archive.extractfile(member)
            if handle is None:
                raise ValueError(f"Nie mozna odczytac metadanych OCI w {path.name}: {name}")
            try:
                payload = json.load(handle)
            except (json.JSONDecodeError, UnicodeDecodeError) as exc:
                raise ValueError(f"Niepoprawne metadane OCI w {path.name}: {name}") from exc
            if not isinstance(payload, dict):
                raise ValueError(f"Metadane OCI nie sa obiektem w {path.name}: {name}")
            document = {str(key): value for key, value in payload.items()}
            documents[name] = document
            return document

        references: set[str] = set()
        architectures: set[str] = set()
        visited: set[str] = set()

        def collect_annotations(value: object) -> None:
            if not isinstance(value, dict):
                return
            for key in OCI_REFERENCE_ANNOTATIONS:
                reference = value.get(key)
                if isinstance(reference, str) and reference:
                    references.add(reference)

        def digest_path(descriptor: dict[str, object]) -> str | None:
            value = descriptor.get("digest")
            if not isinstance(value, str) or not value.startswith("sha256:"):
                return None
            digest_value = value.removeprefix("sha256:")
            if len(digest_value) != 64 or any(
                char not in string.hexdigits for char in digest_value
            ):
                return None
            return f"blobs/sha256/{digest_value.lower()}"

        def visit_document(name: str) -> None:
            if name in visited:
                return
            visited.add(name)
            document = read_document(name)
            collect_annotations(document.get("annotations"))

            manifests = document.get("manifests")
            if isinstance(manifests, list):
                for raw_descriptor in manifests:
                    if not isinstance(raw_descriptor, dict):
                        continue
                    descriptor = {str(key): value for key, value in raw_descriptor.items()}
                    collect_annotations(descriptor.get("annotations"))
                    platform = descriptor.get("platform")
                    if isinstance(platform, dict):
                        normalized = _normalize_architecture(
                            platform.get("os"), platform.get("architecture")
                        )
                        if normalized:
                            architectures.add(normalized)
                    target = digest_path(descriptor)
                    if target and target in members:
                        visit_document(target)
                return

            config = document.get("config")
            if isinstance(config, dict):
                descriptor = {str(key): value for key, value in config.items()}
                target = digest_path(descriptor)
                if target and target in members:
                    config_document = read_document(target)
                    normalized = _normalize_architecture(
                        config_document.get("os"), config_document.get("architecture")
                    )
                    if normalized:
                        architectures.add(normalized)

        visit_document("index.json")
        if not architectures:
            raise ValueError(f"Archiwum OCI nie deklaruje platform: {path.name}")
        return OciArchiveMetadata(
            references=frozenset(references),
            architectures=frozenset(architectures),
        )


def _reference_matches(actual: str, expected: str) -> bool:
    return actual == expected or actual.endswith(f"/{expected}")


def build_image_index(
    images_dir: Path | None, copied_files: list[str], *, release: bool
) -> dict[str, object]:
    archive_paths = [path for path in copied_files if is_image_archive(path)]
    bundled: dict[str, list[str]] = {reference: [] for _, reference in IMAGE_SPECS}
    platforms: dict[str, set[str]] = {reference: set() for _, reference in IMAGE_SPECS}

    for packaged_path in archive_paths:
        relative = PurePosixPath(packaged_path).relative_to("images")
        source_path = images_dir.joinpath(*relative.parts) if images_dir else None
        metadata: OciArchiveMetadata | None = None
        if source_path is not None:
            try:
                metadata = inspect_oci_archive(source_path)
            except ValueError as exc:
                if release:
                    raise
                print(f"WARN: {exc}")

        matches: list[str] = []
        if metadata is not None:
            matches = [
                expected
                for _, expected in IMAGE_SPECS
                if any(_reference_matches(actual, expected) for actual in metadata.references)
            ]
        if not matches and not release:
            lowered = packaged_path.lower()
            matches = [expected for marker, expected in IMAGE_SPECS if marker in lowered]
        if len(matches) != 1:
            if release:
                raise ValueError(
                    f"Archiwum OCI nie wskazuje dokladnie jednego wymaganego obrazu: {relative}"
                )
            print(f"WARN: nie mozna jednoznacznie przypisac archiwum obrazu: {relative}")
            continue
        reference = matches[0]
        bundled[reference].append(packaged_path)
        if metadata is not None:
            platforms[reference].update(metadata.architectures)

    if release:
        assigned = {item for items in bundled.values() for item in items}
        unassigned = sorted(set(archive_paths) - assigned)
        if unassigned:
            raise ValueError(f"Nieprzypisane archiwa OCI: {', '.join(unassigned)}")
        for _, reference in IMAGE_SPECS:
            actual = frozenset(platforms[reference])
            if not bundled[reference] or actual != REQUIRED_ARCHITECTURES:
                expected_text = ", ".join(sorted(REQUIRED_ARCHITECTURES))
                actual_text = ", ".join(sorted(actual)) or "brak"
                raise ValueError(
                    f"Obraz {reference} wymaga platform {expected_text}; znaleziono: {actual_text}"
                )

    return {
        "schemaVersion": 2,
        "serviceId": SERVICE_ID,
        "version": VERSION,
        "architectures": sorted(REQUIRED_ARCHITECTURES),
        "images": [
            {
                "reference": reference,
                "architectures": sorted(platforms[reference]),
                "bundledArchives": sorted(bundled[reference]),
            }
            for _, reference in IMAGE_SPECS
        ],
    }


def write_zip(source: Path, output: Path) -> None:
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_suffix(output.suffix + ".tmp")
    with zipfile.ZipFile(
        temporary, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9
    ) as archive:
        for path in sorted(source.rglob("*")):
            if not path.is_file():
                continue
            relative = path.relative_to(source).as_posix()
            info = zipfile.ZipInfo(relative, FIXED_ZIP_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            archive.writestr(info, path.read_bytes())
    temporary.replace(output)


def sign_checksums(stage: Path, key: Path) -> None:
    openssl = shutil.which("openssl")
    if not openssl:
        raise RuntimeError("Do podpisu wymagany jest openssl z obsluga Ed25519.")
    raw_signature_path = stage / ".signature.ed25519.raw"
    result = subprocess.run(  # noqa: S603 - executable resolved from trusted PATH
        [
            openssl,
            "pkeyutl",
            "-sign",
            "-rawin",
            "-inkey",
            str(key),
            "-in",
            str(stage / "checksums.sha256"),
            "-out",
            str(raw_signature_path),
        ],
        check=False,
        text=True,
        capture_output=True,
    )
    if result.returncode:
        raise RuntimeError(f"Podpis Ed25519 nie powiodl sie: {result.stderr.strip()}")
    raw_signature = raw_signature_path.read_bytes()
    raw_signature_path.unlink(missing_ok=True)
    if len(raw_signature) != 64:
        raise RuntimeError("Podpis Ed25519 ma niepoprawny rozmiar.")
    (stage / "signature.ed25519").write_bytes(
        base64.b64encode(raw_signature) + b"\n"
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--output",
        type=Path,
        default=ROOT / "dist" / f"{SERVICE_ID}-{VERSION}.mspkg",
    )
    parser.add_argument("--images-dir", type=Path, default=None)
    parser.add_argument("--signing-key", type=Path, default=None)
    parser.add_argument(
        "--release",
        action="store_true",
        help=(
            "Wymagaj podpisu Ed25519 oraz kompletnych archiwow OCI obu obrazow "
            "dla linux/amd64 i linux/arm64."
        ),
    )
    parser.add_argument("--skip-validation", action="store_true")
    args = parser.parse_args(argv)

    images_dir = args.images_dir
    if images_dir is None and os.environ.get("PACKAGE_IMAGES_DIR"):
        images_dir = Path(os.environ["PACKAGE_IMAGES_DIR"])
    signing_key = args.signing_key
    if signing_key is None and os.environ.get("SIGNING_KEY"):
        signing_key = Path(os.environ["SIGNING_KEY"])

    if args.release and signing_key is None:
        print("ERROR: --release wymaga --signing-key albo SIGNING_KEY.", file=sys.stderr)
        return 2
    if args.release and images_dir is None:
        print("ERROR: --release wymaga --images-dir albo PACKAGE_IMAGES_DIR.", file=sys.stderr)
        return 2
    if signing_key is not None and not signing_key.is_file():
        print(f"ERROR: klucz podpisu nie istnieje: {signing_key}", file=sys.stderr)
        return 2
    if images_dir is not None and not images_dir.is_dir():
        print(f"ERROR: PACKAGE_IMAGES_DIR nie istnieje: {images_dir}", file=sys.stderr)
        return 2

    if not args.skip_validation:
        result = subprocess.run(  # noqa: S603 - current interpreter and repository script
            [sys.executable, str(ROOT / "scripts" / "platform_validate.py")],
            cwd=ROOT,
            check=False,
        )
        if result.returncode:
            return result.returncode

    try:
        with tempfile.TemporaryDirectory(prefix="imou-mspkg-") as temp:
            stage = Path(temp)
            for name in PAYLOAD_FILES:
                shutil.copyfile(ROOT / "platform" / name, stage / name)
            image_target = stage / "images"
            image_target.mkdir()
            copied_files: list[str] = []
            resolved_images_dir: Path | None = None
            if images_dir:
                resolved_images_dir = images_dir.resolve()
                copied_files = safe_copy_images(resolved_images_dir, image_target)
            image_index = build_image_index(
                resolved_images_dir, copied_files, release=args.release
            )
            (image_target / "index.json").write_text(
                json.dumps(image_index, ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            (stage / "sbom.spdx.json").write_text(
                json.dumps(build_sbom(ROOT, VERSION), ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )

            checksum_lines = []
            for path in sorted(stage.rglob("*")):
                if path.is_file() and path.name not in {
                    "checksums.sha256",
                    "signature.ed25519",
                }:
                    checksum_lines.append(
                        f"{digest(path)}  {path.relative_to(stage).as_posix()}"
                    )
            (stage / "checksums.sha256").write_text(
                "\n".join(checksum_lines) + "\n", encoding="utf-8"
            )

            if signing_key:
                sign_checksums(stage, signing_key.resolve())
            else:
                print(
                    "WARN: tworzona jest niepodpisana paczka deweloperska. "
                    "Uzyj `make platform-sign SIGNING_KEY=/bezpieczna/sciezka/key.pem` "
                    "przed publikacja."
                )
            archive_paths = [path for path in copied_files if is_image_archive(path)]
            if not archive_paths:
                print(
                    "WARN: paczka zawiera przypiete referencje obrazow w images/index.json, "
                    "ale nie archiwa OCI. "
                    "Wydanie offline zbuduj z PACKAGE_IMAGES_DIR zawierajacym obrazy "
                    "dla amd64 i arm64."
                )
            write_zip(stage, args.output.resolve())
    except (OSError, RuntimeError, ValueError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    print(f"PACKAGE: {args.output.resolve()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
