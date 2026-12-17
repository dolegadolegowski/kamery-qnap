from __future__ import annotations

import base64
import hashlib
import io
import json
import sys
import tarfile
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))

import package_platform  # noqa: E402
import platform_conformance  # noqa: E402
import platform_validate  # noqa: E402


def _tar_bytes(archive: tarfile.TarFile, name: str, payload: bytes) -> None:
    info = tarfile.TarInfo(name)
    info.size = len(payload)
    info.mode = 0o644
    archive.addfile(info, io.BytesIO(payload))


def _json_bytes(value: object) -> bytes:
    return json.dumps(value, separators=(",", ":"), sort_keys=True).encode("utf-8")


def _sha256(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


def _write_oci_archive(path: Path, reference: str, architectures: tuple[str, ...]) -> None:
    blobs: dict[str, bytes] = {}
    descriptors: list[dict[str, object]] = []
    for architecture in architectures:
        config = _json_bytes({"architecture": architecture, "os": "linux"})
        config_digest = _sha256(config)
        blobs[config_digest] = config
        manifest = _json_bytes(
            {
                "schemaVersion": 2,
                "mediaType": "application/vnd.oci.image.manifest.v1+json",
                "config": {
                    "mediaType": "application/vnd.oci.image.config.v1+json",
                    "digest": f"sha256:{config_digest}",
                    "size": len(config),
                },
                "layers": [],
            }
        )
        manifest_digest = _sha256(manifest)
        blobs[manifest_digest] = manifest
        descriptors.append(
            {
                "mediaType": "application/vnd.oci.image.manifest.v1+json",
                "digest": f"sha256:{manifest_digest}",
                "size": len(manifest),
                "platform": {"architecture": architecture, "os": "linux"},
                "annotations": {"io.containerd.image.name": reference},
            }
        )
    index = _json_bytes(
        {
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.index.v1+json",
            "manifests": descriptors,
        }
    )
    with tarfile.open(path, "w") as archive:
        _tar_bytes(archive, "oci-layout", b'{"imageLayoutVersion":"1.0.0"}')
        _tar_bytes(archive, "index.json", index)
        for digest, payload in sorted(blobs.items()):
            _tar_bytes(archive, f"blobs/sha256/{digest}", payload)


def _write_key_pair(directory: Path) -> tuple[Path, Path]:
    directory.mkdir(parents=True, exist_ok=True)
    private_key = Ed25519PrivateKey.generate()
    private_path = directory / "release-private.pem"
    public_path = directory / "release-public.pem"
    private_path.write_bytes(
        private_key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    private_path.chmod(0o600)
    public_path.write_bytes(
        private_key.public_key().public_bytes(
            serialization.Encoding.PEM,
            serialization.PublicFormat.SubjectPublicKeyInfo,
        )
    )
    return private_path, public_path


def _release_images(directory: Path) -> None:
    _write_oci_archive(
        directory / "viewer.oci.tar",
        f"registry.invalid/imou-camera-viewer:{package_platform.VERSION}",
        ("amd64", "arm64"),
    )
    _write_oci_archive(
        directory / "media.oci",
        "docker.io/imou-camera-viewer-mediamtx:1.20.0",
        ("amd64", "arm64"),
    )
    (directory / "images.sbom.json").write_text('{"spdxVersion":"SPDX-2.3"}\n')


def test_release_requires_signing_key(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("SIGNING_KEY", raising=False)
    monkeypatch.delenv("PACKAGE_IMAGES_DIR", raising=False)

    result = package_platform.main(
        ["--release", "--skip-validation", "--output", str(tmp_path / "release.mspkg")]
    )

    assert result == 2
    assert not (tmp_path / "release.mspkg").exists()


def test_release_rejects_incomplete_image_platforms(tmp_path: Path) -> None:
    images = tmp_path / "images"
    images.mkdir()
    _write_oci_archive(
        images / "viewer.oci.tar",
        f"imou-camera-viewer:{package_platform.VERSION}",
        ("amd64",),
    )
    _write_oci_archive(
        images / "media.oci.tar",
        "imou-camera-viewer-mediamtx:1.20.0",
        ("amd64", "arm64"),
    )

    with pytest.raises(ValueError, match="linux/arm64"):
        package_platform.build_image_index(
            images,
            ["images/viewer.oci.tar", "images/media.oci.tar"],
            release=True,
        )


def test_release_package_passes_signed_conformance(tmp_path: Path) -> None:
    images = tmp_path / "images"
    images.mkdir()
    _release_images(images)
    private_key, public_key = _write_key_pair(tmp_path)
    package = tmp_path / "release.mspkg"

    result = package_platform.main(
        [
            "--release",
            "--skip-validation",
            "--images-dir",
            str(images),
            "--signing-key",
            str(private_key),
            "--output",
            str(package),
        ]
    )

    assert result == 0
    assert "Weryfikacja podpisu wymaga --public-key." in (
        platform_conformance.validate_package(package, release=True)
    )
    assert platform_conformance.validate_package(package, public_key, release=True) == []
    with zipfile.ZipFile(package) as archive:
        image_index = json.loads(archive.read("images/index.json"))
        signature = archive.read("signature.ed25519")
    assert signature.endswith(b"\n")
    assert signature.count(b"\n") == 1
    assert len(base64.b64decode(signature[:-1], validate=True)) == 64
    bundled = [
        item
        for image in image_index["images"]
        for item in image["bundledArchives"]
    ]
    assert set(bundled) == {"images/viewer.oci.tar", "images/media.oci"}
    assert "images/images.sbom.json" not in bundled


def test_conformance_rejects_unchecksummed_file(tmp_path: Path) -> None:
    images = tmp_path / "images"
    images.mkdir()
    _release_images(images)
    private_key, public_key = _write_key_pair(tmp_path)
    package = tmp_path / "release.mspkg"
    assert (
        package_platform.main(
            [
                "--release",
                "--skip-validation",
                "--images-dir",
                str(images),
                "--signing-key",
                str(private_key),
                "--output",
                str(package),
            ]
        )
        == 0
    )
    with zipfile.ZipFile(package, "a") as archive:
        archive.writestr("unexpected.txt", b"not covered")

    errors = platform_conformance.validate_package(package, public_key, release=True)

    assert any("Brak sum SHA-256" in error and "unexpected.txt" in error for error in errors)


def test_conformance_rejects_wrong_ed25519_key(tmp_path: Path) -> None:
    images = tmp_path / "images"
    images.mkdir()
    _release_images(images)
    private_key, _ = _write_key_pair(tmp_path)
    _, wrong_public_key = _write_key_pair(tmp_path / "wrong")
    package = tmp_path / "release.mspkg"
    assert (
        package_platform.main(
            [
                "--release",
                "--skip-validation",
                "--images-dir",
                str(images),
                "--signing-key",
                str(private_key),
                "--output",
                str(package),
            ]
        )
        == 0
    )

    errors = platform_conformance.validate_package(package, wrong_public_key, release=True)

    assert "Niepoprawny podpis Ed25519 paczki." in errors


def test_conformance_rejects_raw_signature(tmp_path: Path) -> None:
    _, public_key = _write_key_pair(tmp_path)

    error = platform_conformance._verify_signature(
        b"checksums\n", b"x" * 64, public_key
    )

    assert error == "signature.ed25519 nie jest kanonicznym Base64 zakonczonym nowa linia."


def test_development_package_allows_missing_signature_and_images(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    package = tmp_path / "development.mspkg"
    assert (
        package_platform.main(
            ["--skip-validation", "--output", str(package)]
        )
        == 0
    )

    errors = platform_conformance.validate_package(package)

    assert errors == []
    output = capsys.readouterr().out
    assert "paczka deweloperska nie ma signature.ed25519" in output
    assert "nie zawiera kompletnego zestawu obrazow" in output
    strict_errors = platform_conformance.validate_package(package, release=True)
    assert any("signature.ed25519" in error for error in strict_errors)
    assert any("nie ma archiwum OCI" in error for error in strict_errors)


def test_conformance_release_requires_package(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(
        platform_conformance.subprocess,
        "run",
        lambda *args, **kwargs: SimpleNamespace(returncode=0),
    )

    result = platform_conformance.main(
        ["--release", "--package", str(tmp_path / "missing.mspkg")]
    )

    assert result == 1
    assert "Brak paczki" in capsys.readouterr().err


def test_managed_compose_validator_rejects_injected_configs_and_secrets(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(platform_validate, "ROOT", tmp_path)
    compose = tmp_path / "compose.yaml"
    compose.write_text(
        """services:
  app:
    image: imou-camera-viewer:0.1.0
    read_only: true
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    environment:
      JWT_ISSUER: portal-control-api
      JWT_AUDIENCE: imou-camera-viewer
      JWT_JWKS_URL: http://control-api:8000/.well-known/jwks.json
      PLATFORM_NOTIFICATIONS_URL: http://control-api:8000/internal/v1/services/imou-camera-viewer/notifications
      SERVICE_TOKEN_FILE: /run/portal-secrets/notification_credential
    configs:
      - service-config
  mediamtx:
    image: imou-camera-viewer-mediamtx:1.20.0
configs:
  service-config: {}
secrets:
  service-token: {}
""",
        encoding="utf-8",
    )
    report = platform_validate.Report()

    platform_validate.validate_compose_text(compose, managed=True, report=report)

    assert any("top-level configs/secrets" in error for error in report.errors)
    assert any("configs/secrets/env_file" in error for error in report.errors)


def test_managed_compose_validator_rejects_hard_coded_portal_origin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(platform_validate, "ROOT", tmp_path)
    source = (SCRIPTS.parent / "platform" / "compose.yaml").read_text(encoding="utf-8")
    assert "PLATFORM_ORIGIN" not in source
    compose = tmp_path / "compose.yaml"
    compose.write_text(
        source.replace(
            "      PLATFORM_NOTIFICATIONS_URL:",
            "      PLATFORM_ORIGIN: http://192.168.77.224:8080\n"
            "      PLATFORM_NOTIFICATIONS_URL:",
        ),
        encoding="utf-8",
    )
    report = platform_validate.Report()

    platform_validate.validate_compose_text(compose, managed=True, report=report)

    assert any("originu Portalu" in error for error in report.errors)
