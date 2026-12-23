#!/usr/bin/env python3
"""Validate source, .mspkg integrity and (optionally) running platform endpoints."""

from __future__ import annotations

import argparse
import base64
import binascii
import hashlib
import json
import os
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path, PurePosixPath

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

ROOT = Path(__file__).resolve().parents[1]
SERVICE_ID = "imou-camera-viewer"
VERSION = "0.5.0"
REQUIRED_ARCHITECTURES = frozenset({"linux/amd64", "linux/arm64"})
REQUIRED_IMAGE_REFERENCES = frozenset(
    {f"imou-camera-viewer:{VERSION}", "imou-camera-viewer-mediamtx:1.20.0"}
)
IMAGE_ARCHIVE_SUFFIXES = frozenset({".tar", ".oci"})
CHECKSUM_EXCLUSIONS = frozenset({"checksums.sha256", "signature.ed25519"})
MAX_METADATA_BYTES = 16 * 1024 * 1024
REQUIRED = {
    "manifest.yaml",
    "compose.yaml",
    "config.schema.json",
    "config.defaults.json",
    "icon.svg",
    "release-notes.md",
    "checksums.sha256",
    "sbom.spdx.json",
    "images/index.json",
}


def safe_name(name: str) -> bool:
    path = PurePosixPath(name)
    return (
        bool(name)
        and name != "."
        and not path.is_absolute()
        and ".." not in path.parts
        and "\\" not in name
    )


def _is_image_archive(name: str) -> bool:
    return PurePosixPath(name).suffix.lower() in IMAGE_ARCHIVE_SUFFIXES


def _sha256_zip_entry(archive: zipfile.ZipFile, name: str) -> str:
    hasher = hashlib.sha256()
    with archive.open(name, "r") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def _parse_checksums(payload: bytes) -> tuple[dict[str, str], list[str]]:
    errors: list[str] = []
    try:
        text = payload.decode("utf-8")
    except UnicodeDecodeError:
        return {}, ["checksums.sha256 nie jest poprawnym UTF-8."]
    entries: dict[str, str] = {}
    for line_number, line in enumerate(text.splitlines(), start=1):
        parts = line.split("  ", 1)
        if len(parts) != 2:
            errors.append(f"Niepoprawny wpis checksum w linii {line_number}.")
            continue
        checksum, name = parts
        if (
            len(checksum) != 64
            or any(character not in "0123456789abcdef" for character in checksum)
            or not name
            or not safe_name(name)
        ):
            errors.append(f"Niepoprawny wpis checksum w linii {line_number}.")
            continue
        if name in entries:
            errors.append(f"Zduplikowany wpis checksum: {name}")
            continue
        entries[name] = checksum
    return entries, errors


def _verify_signature(
    checksum_payload: bytes, signature: bytes, public_key_path: Path | None
) -> str | None:
    if (
        not signature.endswith(b"\n")
        or signature.count(b"\n") != 1
        or b"\r" in signature
    ):
        return "signature.ed25519 nie jest kanonicznym Base64 zakonczonym nowa linia."
    encoded_signature = signature[:-1]
    try:
        raw_signature = base64.b64decode(encoded_signature, validate=True)
    except (binascii.Error, ValueError):
        return "signature.ed25519 nie jest poprawnym Base64."
    if len(raw_signature) != 64 or base64.b64encode(raw_signature) != encoded_signature:
        return "signature.ed25519 nie zawiera kanonicznego podpisu Ed25519."
    if public_key_path is None:
        return "Weryfikacja podpisu wymaga --public-key."
    try:
        key_payload = public_key_path.read_bytes()
        key = serialization.load_pem_public_key(key_payload)
    except (OSError, TypeError, ValueError):
        return "Nie mozna odczytac klucza publicznego Ed25519."
    if not isinstance(key, Ed25519PublicKey):
        return "Klucz publiczny nie jest kluczem Ed25519."
    try:
        key.verify(raw_signature, checksum_payload)
    except InvalidSignature:
        return "Niepoprawny podpis Ed25519 paczki."
    return None


def _validate_image_index(payload: object, names: set[str], *, release: bool) -> list[str]:
    errors: list[str] = []
    completeness_errors: list[str] = []
    if not isinstance(payload, dict):
        return ["images/index.json nie zawiera obiektu."]
    if payload.get("schemaVersion") != 2:
        errors.append("images/index.json wymaga schemaVersion=2.")
    if payload.get("serviceId") != SERVICE_ID or payload.get("version") != VERSION:
        errors.append("images/index.json ma niepoprawna usluge lub wersje.")
    architectures = payload.get("architectures")
    if (
        not isinstance(architectures, list)
        or not all(isinstance(item, str) for item in architectures)
        or set(architectures) != REQUIRED_ARCHITECTURES
    ):
        errors.append("images/index.json nie deklaruje dokladnie amd64 i arm64.")

    raw_images = payload.get("images")
    if not isinstance(raw_images, list):
        return [*errors, "images/index.json nie zawiera listy obrazow."]

    found_references: set[str] = set()
    referenced_archives: set[str] = set()
    for raw_image in raw_images:
        if not isinstance(raw_image, dict):
            errors.append("images/index.json zawiera niepoprawny rekord obrazu.")
            continue
        reference = raw_image.get("reference")
        if not isinstance(reference, str) or reference not in REQUIRED_IMAGE_REFERENCES:
            errors.append("images/index.json zawiera nieoczekiwana referencje obrazu.")
            continue
        if reference in found_references:
            errors.append(f"Zduplikowana referencja obrazu: {reference}")
        found_references.add(reference)

        image_architectures = raw_image.get("architectures")
        if (
            not isinstance(image_architectures, list)
            or not all(isinstance(item, str) for item in image_architectures)
            or set(image_architectures) != REQUIRED_ARCHITECTURES
        ):
            completeness_errors.append(
                f"Obraz {reference} nie obejmuje dokladnie amd64 i arm64."
            )

        bundled = raw_image.get("bundledArchives")
        if not isinstance(bundled, list) or not bundled:
            completeness_errors.append(f"Obraz {reference} nie ma archiwum OCI.")
            continue
        for item in bundled:
            if (
                not isinstance(item, str)
                or not safe_name(item)
                or not item.startswith("images/")
                or not _is_image_archive(item)
            ):
                errors.append(f"Obraz {reference} ma niepoprawna sciezke archiwum.")
                continue
            if item in referenced_archives:
                errors.append(f"Archiwum obrazu jest wskazane wielokrotnie: {item}")
            referenced_archives.add(item)
            if item not in names:
                errors.append(f"Brak zadeklarowanego archiwum obrazu: {item}")

    missing_references = sorted(REQUIRED_IMAGE_REFERENCES - found_references)
    if missing_references:
        completeness_errors.append(
            f"Brak wymaganych obrazow: {', '.join(missing_references)}"
        )
    actual_archives = {
        name for name in names if name.startswith("images/") and _is_image_archive(name)
    }
    unreferenced = sorted(actual_archives - referenced_archives)
    if unreferenced:
        completeness_errors.append(
            f"Archiwa obrazow bez wpisu w indeksie: {', '.join(unreferenced)}"
        )
    unexpected = sorted(referenced_archives - actual_archives)
    if unexpected:
        completeness_errors.append(
            f"Indeks wskazuje brakujace archiwa: {', '.join(unexpected)}"
        )
    if release:
        errors.extend(completeness_errors)
    elif completeness_errors:
        print(
            "WARN: paczka deweloperska nie zawiera kompletnego zestawu obrazow "
            "dla amd64 i arm64."
        )
    return errors


def validate_package(
    path: Path, public_key: Path | None = None, *, release: bool = False
) -> list[str]:
    errors: list[str] = []
    try:
        archive_context = zipfile.ZipFile(path, "r")
    except (OSError, zipfile.BadZipFile):
        return ["Paczka nie jest poprawnym archiwum ZIP."]
    with archive_context as archive:
        all_names = archive.namelist()
        if len(all_names) != len(set(all_names)):
            return ["Paczka zawiera zduplikowane sciezki."]
        names = {name for name in all_names if not name.endswith("/")}
        if any(not safe_name(name) for name in names):
            errors.append("Paczka zawiera sciezke absolutna lub path traversal.")
            return errors
        missing = sorted(REQUIRED - names)
        if missing:
            errors.append(f"Brak plikow w paczce: {', '.join(missing)}")
        if release and "signature.ed25519" not in names:
            errors.append("Brak plikow w paczce: signature.ed25519")
        checksum_info = archive.NameToInfo.get("checksums.sha256")
        if checksum_info is None:
            return errors
        if checksum_info.file_size > MAX_METADATA_BYTES:
            return [*errors, "checksums.sha256 jest zbyt duzy."]
        checksum_payload = archive.read("checksums.sha256")
        checksums, checksum_errors = _parse_checksums(checksum_payload)
        errors.extend(checksum_errors)
        expected_checksum_names = names - CHECKSUM_EXCLUSIONS
        missing_checksums = sorted(expected_checksum_names - checksums.keys())
        excess_checksums = sorted(checksums.keys() - expected_checksum_names)
        if missing_checksums:
            errors.append(f"Brak sum SHA-256 dla plikow: {', '.join(missing_checksums)}")
        if excess_checksums:
            errors.append(f"Nadmiarowe wpisy checksum: {', '.join(excess_checksums)}")
        for name in sorted(expected_checksum_names & checksums.keys()):
            actual = _sha256_zip_entry(archive, name)
            if actual != checksums[name]:
                errors.append(f"Niezgodna suma SHA-256: {name}")

        signature_info = archive.NameToInfo.get("signature.ed25519")
        if signature_info is not None:
            if signature_info.file_size > 1024:
                errors.append("signature.ed25519 jest zbyt duzy.")
            elif public_key is None and not release:
                print(
                    "WARN: paczka ma podpis, ale nie podano --public-key; "
                    "autentycznosc nie zostala zweryfikowana."
                )
            else:
                signature_error = _verify_signature(
                    checksum_payload, archive.read("signature.ed25519"), public_key
                )
                if signature_error:
                    errors.append(signature_error)
        elif not release:
            print("WARN: paczka deweloperska nie ma signature.ed25519.")
        parsed_json: dict[str, object] = {}
        json_entries = (
            "config.schema.json",
            "config.defaults.json",
            "sbom.spdx.json",
            "images/index.json",
        )
        for json_name in json_entries:
            if json_name in names:
                try:
                    info = archive.getinfo(json_name)
                    if info.file_size > MAX_METADATA_BYTES:
                        raise ValueError
                    parsed_json[json_name] = json.loads(archive.read(json_name))
                except (json.JSONDecodeError, UnicodeDecodeError):
                    errors.append(f"Niepoprawny JSON: {json_name}")
                except ValueError:
                    errors.append(f"Zbyt duzy JSON: {json_name}")
        image_index = parsed_json.get("images/index.json")
        if image_index is not None:
            errors.extend(_validate_image_index(image_index, names, release=release))
    return errors


def get_json(url: str) -> dict[str, object]:
    if urllib.parse.urlsplit(url).scheme not in {"http", "https"}:
        raise ValueError("Dozwolone sa tylko adresy HTTP/HTTPS")
    request = urllib.request.Request(  # noqa: S310 - scheme checked immediately above
        url, headers={"Accept": "application/json"}
    )
    with urllib.request.urlopen(request, timeout=5) as response:  # noqa: S310
        if response.status != 200:
            raise RuntimeError(f"HTTP {response.status}")
        payload = json.load(response)
        if not isinstance(payload, dict):
            raise ValueError("Endpoint nie zwrocil obiektu JSON")
        return {str(key): value for key, value in payload.items()}


def validate_runtime(base_url: str) -> list[str]:
    errors: list[str] = []
    base = base_url.rstrip("/")
    paths = (
        "/platform/health/live",
        "/platform/health/ready",
        "/platform/version",
        "/platform/metadata",
    )
    for path in paths:
        try:
            payload = get_json(base + path)
        except (OSError, ValueError, RuntimeError, urllib.error.URLError) as exc:
            errors.append(f"{path}: {exc}")
            continue
        if payload.get("serviceId") != SERVICE_ID:
            errors.append(f"{path}: niepoprawne serviceId.")
        if payload.get("version") != VERSION:
            errors.append(f"{path}: niepoprawna wersja.")
    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--package",
        type=Path,
        default=ROOT / "dist" / f"{SERVICE_ID}-{VERSION}.mspkg",
    )
    parser.add_argument(
        "--public-key",
        type=Path,
        default=None,
        help="Zaufany klucz publiczny Ed25519 PEM do weryfikacji signature.ed25519.",
    )
    parser.add_argument(
        "--release",
        action="store_true",
        help="Wymagaj podpisu, zaufanego klucza oraz kompletnych obrazow obu architektur.",
    )
    parser.add_argument("--base-url", default=os.environ.get("CONFORMANCE_BASE_URL", ""))
    parser.add_argument("--require-package", action="store_true")
    args = parser.parse_args(argv)
    validation = subprocess.run(  # noqa: S603 - current interpreter and repository script
        [sys.executable, str(ROOT / "scripts" / "platform_validate.py")],
        cwd=ROOT,
        check=False,
    )
    if validation.returncode:
        return validation.returncode
    errors: list[str] = []
    if args.package.is_file():
        errors.extend(validate_package(args.package, args.public_key, release=args.release))
    elif args.require_package or args.release:
        errors.append(f"Brak paczki {args.package}.")
    else:
        print("WARN: brak paczki; pominieto kontrole jej integralnosci.")
    if args.base_url:
        errors.extend(validate_runtime(args.base_url))
    else:
        print("WARN: CONFORMANCE_BASE_URL nie ustawiony; pominieto test uruchomionych endpointow.")
    if errors:
        for error in errors:
            print(f"ERROR: {error}", file=sys.stderr)
        return 1
    print(
        "OK: lokalne testy zgodnosci przeszly. "
        "Wynik fallback nie jest certyfikacja Portalu Uslug."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
