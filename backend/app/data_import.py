"""One-time import of an existing installation's data (standalone QNAP image).

The bundle IMPORT_DIR/kamery-dane.tar can carry two independent groups:

- the camera service: the encryption key, the encrypted camera list, the mosaic
  layout and the encrypted Domofon hub link (top-level files). They are taken
  while DATA_DIR holds no cameras (no camera file yet, or the empty one an
  earlier start without the bundle wrote);
- the Domofon hub that runs in the same container: `domofon/config.json` and its
  state `domofon/state/clients.json` and `domofon/state/hikconnect.json`. They are
  taken while DATA_DIR has no `domofon/config.json`, so a hub can be added to an
  installation that already has its cameras.

Only these regular files are read from the archive; links, directories, other
names and oversized members are ignored. Everything is written with mode 0600
(directories 0700) by the container's own user. Runs before the cipher is
created and before the hub starts, so both see the imported files.
"""

from __future__ import annotations

import json
import logging
import os
import posixpath
import tarfile
from pathlib import Path

logger = logging.getLogger(__name__)

BUNDLE_NAME = "kamery-dane.tar"
CAMERAS_FILE = "cameras.enc.json"
ALLOWED = frozenset({"master.key", CAMERAS_FILE, "layout.json", "hub.enc.json"})
DOMOFON_CONFIG = "domofon/config.json"
DOMOFON_FILES = frozenset(
    {DOMOFON_CONFIG, "domofon/state/clients.json", "domofon/state/hikconnect.json"}
)
MAX_MEMBER_BYTES = 4 * 1024 * 1024


def _write_private(path: Path, content: bytes) -> None:
    temporary = path.with_name(f".{path.name}.import")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(content)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, path)


def _private_dir(path: Path) -> None:
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    path.chmod(0o700)


def _has_cameras(path: Path) -> bool:
    """True when the camera file lists cameras (or cannot be read: never overwrite it)."""

    if not path.exists():
        return False
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
        return bool(document.get("cameras"))
    except (OSError, ValueError, AttributeError):
        return True


def import_data_bundle(data_dir: Path, import_dir: Path | None) -> list[str]:
    """Import what DATA_DIR still lacks from the bundle; returns the imported names.

    Never raises: a missing, unreadable, truncated or foreign bundle is logged and
    the app starts with what DATA_DIR already holds.
    """

    if import_dir is None:
        return []
    try:
        return _import(data_dir, import_dir / BUNDLE_NAME)
    except Exception:  # noqa: BLE001 - an import problem must never stop the service
        logger.warning(
            "data_import_failed",
            extra={"event": "data.import.failed", "reason": "error"},
            exc_info=True,
        )
        return []


def _read_bundle(bundle: Path) -> dict[str, bytes] | None:
    files: dict[str, bytes] = {}
    try:
        with tarfile.open(bundle, mode="r:*") as archive:
            members = archive.getmembers()
            # tarfile reads a file cut at a member boundary as a shorter archive:
            # only a file that ends with the end-of-archive block is complete
            fileobj = archive.fileobj
            if fileobj is None:
                raise tarfile.ReadError("archive file not open")
            fileobj.seek(archive.offset)
            if fileobj.read(tarfile.BLOCKSIZE) != tarfile.NUL * tarfile.BLOCKSIZE:
                raise tarfile.ReadError("no end-of-archive block: the file is incomplete")
            for member in members:
                name = posixpath.normpath(member.name.lstrip("/"))
                if (
                    not member.isreg()
                    or name not in ALLOWED | DOMOFON_FILES
                    or member.size > MAX_MEMBER_BYTES
                ):
                    continue
                handle = archive.extractfile(member)
                if handle is not None:
                    files[name] = handle.read(MAX_MEMBER_BYTES + 1)[:MAX_MEMBER_BYTES]
    except (OSError, EOFError, tarfile.TarError):
        logger.warning(
            "data_import_unreadable",
            extra={"event": "data.import.failed", "reason": "unreadable"},
        )
        return None
    return files


def _incomplete(group: str) -> None:
    logger.warning(
        "data_import_incomplete",
        extra={"event": "data.import.failed", "reason": "incomplete", "group": group},
    )


def _import(data_dir: Path, bundle: Path) -> list[str]:
    if not bundle.is_file():
        return []
    want_cameras = not _has_cameras(data_dir / CAMERAS_FILE)
    want_hub = not (data_dir / DOMOFON_CONFIG).exists()
    if not (want_cameras or want_hub):
        return []
    files = _read_bundle(bundle)
    if files is None:
        return []
    imported: list[str] = []

    cameras = {name: files[name] for name in ALLOWED if name in files}
    if want_cameras and (cameras or not any(name in files for name in DOMOFON_FILES)):
        if CAMERAS_FILE in cameras and "master.key" in cameras:
            _private_dir(data_dir)
            # the camera list last: until it exists the import is retried on the next start
            for name in sorted(cameras, key=lambda item: item == CAMERAS_FILE):
                _write_private(data_dir / name, cameras[name])
            imported += cameras
        else:
            _incomplete("cameras")

    hub = {name: files[name] for name in DOMOFON_FILES if name in files}
    if want_hub and hub:
        if DOMOFON_CONFIG in hub:
            _private_dir(data_dir)
            _private_dir(data_dir / "domofon" / "state")
            _private_dir(data_dir / "domofon")
            # the configuration last: until it exists the hub does not start and the
            # import is retried on the next start
            for name in sorted(hub, key=lambda item: item == DOMOFON_CONFIG):
                _write_private(data_dir / name, hub[name])
            imported += hub
            missing = sorted(DOMOFON_FILES - hub.keys())
            if missing:
                # allowed (a new hub has no state yet), but a moved hub without its
                # paired devices or Hik-Connect session has to pair and log in again
                logger.warning(
                    "data_import_hub_without_state",
                    extra={"event": "data.import.partial", "group": "domofon", "missing": missing},
                )
        else:
            _incomplete("domofon")

    if imported:
        logger.info("data_imported", extra={"event": "data.import", "files": sorted(imported)})
    return sorted(imported)
