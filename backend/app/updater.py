"""Self-updater of the QNAP application (the second service, "aktualizator").

Trust. A release is installed only when its manifest (the `release.json` asset
of a GitHub release) carries a valid Ed25519 signature made with a key whose
public half is baked into the running image (`/opt/kamery/release-keys/*.pub`).
The private key stays on the developer's machine, so GitHub holds no secret and
a hijacked GitHub account or workflow cannot ship code to the NAS. The manifest
pins the image by digest: what is pulled from ghcr.io is exactly what was signed.
Nothing here needs a login: the GitHub API and ghcr.io are read anonymously.

Flow (a check at start and every UPDATE_CHECK_HOURS; installs only in the window):

1. find the main container (label pl.kamery.role=main, same compose project);
2. GET <api>/repos/<repo>/releases/latest, download release.json and its .sig,
   verify the signature, parse the manifest, compare versions (never downgrade);
3. inside the update window: pull image@digest and check its labels (version,
   revision, source, platform);
4. back up the data volume with a helper container from the current image (it
   runs as the app user, without network);
5. stop the main container, rename it, create the new one with the same settings
   (only values the container set itself; the image's own defaults come from the
   new image), start it, wait until it is healthy and stays so for a while;
6. failure: remove the new container, restore the backup, start the old one and
   never retry that version; success: remove the old container, prune old
   images, then replace this updater container with one from the new image.

Every step is recorded in the state volume first, so a restart in the middle
(power cut, NAS reboot) finishes or rolls back the operation.

The same module, run with an argument, is the helper (`backup`, `restore`) and
the container health check (`health`).
"""

from __future__ import annotations

import base64
import contextlib
import copy
import hashlib
import http.client
import json
import os
import re
import shutil
import socket
import sys
import tarfile
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Iterator
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

ROLE_LABEL = "pl.kamery.role"
ROLE_MAIN = "main"
ROLE_UPDATER = "updater"
ROLE_HELPER = "helper"
PROJECT_LABEL = "com.docker.compose.project"
COMPOSE_IMAGE_LABEL = "com.docker.compose.image"
VERSION_LABEL = "org.opencontainers.image.version"
REVISION_LABEL = "org.opencontainers.image.revision"
SOURCE_LABEL = "org.opencontainers.image.source"
APP_NAME = "kamery-qnap"
MANIFEST_ASSET = "release.json"
SIGNATURE_ASSET = "release.json.sig"
SIGNATURE_FORMAT = "kamery-ed25519-v2"
MAX_SIGNATURES = 4
OLD_SUFFIX = "-przed-aktualizacja"
STABLE_TAG = "stable"
BACKUP_DIR = ".aktualizacje"
BACKUP_KEEP = 3
MAX_BACKUP_BYTES = 512 * 1024 * 1024
MAX_ASSET_BYTES = 64 * 1024
MAX_SIGNATURE_BYTES = 4096
BACKUP_FREE_MARGIN = 64 * 1024 * 1024
HEARTBEAT_MAX_AGE_S = 600
RETRY_HANDOVER_S = 300.0
# a pending release seen longer ago than this is asked for again before it is installed
CONFIRM_MAX_AGE_S = 600.0
TICK_S = 30.0
SELF_READY_WAIT_S = 300.0

VERSION_RE = re.compile(r"^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$")
DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
REVISION_RE = re.compile(r"^[0-9a-f]{40}$")
REPO_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})/[A-Za-z0-9._-]{1,100}$")
WINDOW_RE = re.compile(r"^([01][0-9]|2[0-3]):([0-5][0-9])-([01][0-9]|2[0-3]):([0-5][0-9])$")
ALWAYS = frozenset({"", "zawsze", "always", "0"})

Json = dict[str, Any]


def log(message: str) -> None:
    print(f"aktualizator: {message}", flush=True)


# --------------------------------------------------------------------------- versions


@dataclass(frozen=True, order=True)
class Version:
    major: int
    minor: int
    patch: int

    @classmethod
    def parse(cls, value: object) -> Version:
        match = VERSION_RE.match(value) if isinstance(value, str) else None
        if not match:
            raise ValueError(f"not a version: {value!r}")
        return cls(int(match[1]), int(match[2]), int(match[3]))

    @classmethod
    def maybe(cls, value: object) -> Version | None:
        try:
            return cls.parse(value)
        except ValueError:
            return None

    def __str__(self) -> str:
        return f"{self.major}.{self.minor}.{self.patch}"


# --------------------------------------------------------------------------- settings


@dataclass(frozen=True)
class Window:
    """Local time span in which an update may be installed (may cross midnight)."""

    start: int  # minutes after midnight
    end: int

    @classmethod
    def parse(cls, value: str) -> Window | None:
        text = value.strip().lower()
        if text in ALWAYS:
            return None
        match = WINDOW_RE.match(text.replace(" ", "").replace("–", "-"))
        if not match:
            raise ValueError(f"UPDATE_WINDOW must look like 03:00-05:00 or 'zawsze': {value!r}")
        start = int(match[1]) * 60 + int(match[2])
        end = int(match[3]) * 60 + int(match[4])
        if start == end:
            raise ValueError("UPDATE_WINDOW start and end are equal")
        return cls(start, end)

    def contains(self, moment: datetime) -> bool:
        minute = moment.hour * 60 + moment.minute
        if self.start < self.end:
            return self.start <= minute < self.end
        return minute >= self.start or minute < self.end

    def __str__(self) -> str:
        return (
            f"{self.start // 60:02d}:{self.start % 60:02d}–{self.end // 60:02d}:{self.end % 60:02d}"
        )


def _flag(env: dict[str, str], name: str, default: bool) -> bool:
    value = env.get(name, "").strip().lower()
    if not value:
        return default
    if value in {"1", "true", "yes", "tak", "on"}:
        return True
    if value in {"0", "false", "no", "nie", "off"}:
        return False
    raise ValueError(f"{name} must be true or false: {value!r}")


def _number(env: dict[str, str], name: str, default: float, low: float, high: float) -> float:
    raw = env.get(name, "").strip()
    if not raw:
        return default
    value = float(raw)
    if not low <= value <= high:
        raise ValueError(f"{name} must be between {low:g} and {high:g}: {raw!r}")
    return value


@dataclass(frozen=True)
class UpdaterConfig:
    repo: str
    image: str
    channel: str
    auto_update: bool
    window: Window | None
    check_interval_s: float
    health_timeout_s: float
    soak_s: float
    state_dir: Path
    keys_dir: Path
    socket_path: str
    api_base: str

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> UpdaterConfig:
        env = dict(os.environ) if env is None else env
        repo = env.get("UPDATE_REPO", "").strip()
        if not REPO_RE.match(repo):
            raise ValueError(f"UPDATE_REPO must be owner/name: {repo!r}")
        image = env.get("UPDATE_IMAGE", "").strip() or f"ghcr.io/{repo.lower()}"
        if not re.match(r"^[a-z0-9.-]+(?::[0-9]+)?/[a-z0-9._/-]+$", image):
            raise ValueError(
                f"UPDATE_IMAGE must be a lowercase image name without a tag: {image!r}"
            )
        channel = env.get("UPDATE_CHANNEL", "stable").strip().lower() or "stable"
        if channel not in {"stable", "test"}:
            raise ValueError("UPDATE_CHANNEL must be stable or test")
        api_base = env.get("UPDATE_API_BASE", "https://api.github.com").strip().rstrip("/")
        if urllib.parse.urlsplit(api_base).scheme not in {"https", "http"}:
            raise ValueError(f"UPDATE_API_BASE must be an http(s) URL: {api_base!r}")
        return cls(
            repo=repo,
            image=image,
            channel=channel,
            auto_update=_flag(env, "AUTO_UPDATE", True),
            window=Window.parse(env.get("UPDATE_WINDOW", "03:00-05:00")),
            check_interval_s=_number(env, "UPDATE_CHECK_HOURS", 6, 1, 168) * 3600,
            health_timeout_s=_number(env, "UPDATE_HEALTH_TIMEOUT_S", 300, 30, 1800),
            soak_s=_number(env, "UPDATE_SOAK_S", 90, 0, 1800),
            state_dir=Path(env.get("UPDATER_STATE_DIR", "/state")),
            keys_dir=Path(env.get("UPDATER_KEYS_DIR", "/opt/kamery/release-keys")),
            socket_path=env.get("DOCKER_SOCKET", "/var/run/docker.sock"),
            api_base=api_base,
        )

    @property
    def stable_ref(self) -> str:
        return f"{self.image}:{STABLE_TAG}"

    @property
    def source_url(self) -> str:
        return f"https://github.com/{self.repo}"


# --------------------------------------------------------------------------- signatures


def key_id(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()[:16]


def load_keys(directory: Path) -> dict[str, Ed25519PublicKey]:
    """Public keys allowed to sign releases: one base64 raw key per *.pub file."""

    keys: dict[str, Ed25519PublicKey] = {}
    if not directory.is_dir():
        return keys
    for path in sorted(directory.glob("*.pub")):
        lines = [
            line.strip()
            for line in path.read_text(encoding="ascii").splitlines()
            if line.strip() and not line.lstrip().startswith("#")
        ]
        if len(lines) != 1:
            raise ValueError(f"{path.name}: expected one base64 key line")
        raw = base64.b64decode(lines[0], validate=True)
        if len(raw) != 32:
            raise ValueError(f"{path.name}: not an Ed25519 public key")
        keys[key_id(raw)] = Ed25519PublicKey.from_public_bytes(raw)
    return keys


class ManifestError(ValueError):
    """The release does not pass verification (never installed)."""


@dataclass(frozen=True)
class Manifest:
    version: Version
    image: str
    digest: str
    revision: str
    min_version: Version | None
    notes: str

    def to_json(self) -> Json:
        return {
            "version": str(self.version),
            "image": self.image,
            "digest": self.digest,
            "revision": self.revision,
            "min_version": str(self.min_version) if self.min_version else None,
            "notes": self.notes,
        }

    @classmethod
    def from_json(cls, data: Json) -> Manifest:
        return cls(
            version=Version.parse(data["version"]),
            image=str(data["image"]),
            digest=str(data["digest"]),
            revision=str(data["revision"]),
            min_version=Version.maybe(data.get("min_version")),
            notes=str(data.get("notes") or ""),
        )


def verify_manifest(
    raw: bytes, signature: bytes, keys: dict[str, Ed25519PublicKey], config: UpdaterConfig
) -> Manifest:
    """Check the signature over the exact manifest bytes, then its content."""

    if not keys:
        raise ManifestError("no release keys in the image")
    if len(signature) > MAX_SIGNATURE_BYTES:
        raise ManifestError("signature file too large")
    try:
        envelope = json.loads(signature.decode("utf-8"))
        fmt = envelope["format"]
        items = envelope["signatures"]
        if not isinstance(items, list) or not 1 <= len(items) <= MAX_SIGNATURES:
            raise TypeError("signatures")
        entries = [
            (item["key"], base64.b64decode(item["signature"], validate=True)) for item in items
        ]
    except (ValueError, KeyError, TypeError, UnicodeDecodeError, RecursionError) as exc:
        raise ManifestError("unreadable signature file") from exc
    # one signature per key: two during a key rotation, so updaters that know only
    # the old key and updaters that know only the new one both accept the release
    known = [(kid, sig) for kid, sig in entries if isinstance(kid, str) and kid in keys]
    if fmt != SIGNATURE_FORMAT or not known:
        raise ManifestError("signature made with an unknown key or format")
    for kid, sig in known:
        try:
            keys[kid].verify(sig, raw)
        except InvalidSignature as exc:
            raise ManifestError("invalid signature") from exc
    try:
        data = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError, RecursionError) as exc:
        raise ManifestError("signed manifest is not JSON") from exc
    if not isinstance(data, dict) or data.get("schema") != 1 or data.get("app") != APP_NAME:
        raise ManifestError("signed manifest is for another application or schema")
    try:
        manifest = Manifest.from_json(data)
    except (KeyError, ValueError) as exc:
        raise ManifestError(f"signed manifest is incomplete: {exc}") from exc
    if manifest.image != config.image:
        raise ManifestError(f"signed manifest is for image {manifest.image}, not {config.image}")
    if not DIGEST_RE.match(manifest.digest) or not REVISION_RE.match(manifest.revision):
        raise ManifestError("signed manifest has a malformed digest or revision")
    if data.get("min_version") not in (None, "") and manifest.min_version is None:
        raise ManifestError("signed manifest has a malformed min_version")
    return manifest


# --------------------------------------------------------------------------- GitHub

Fetch = Callable[[str, int], bytes]


class NotFound(LookupError):
    pass


class _HttpsOnlyRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> urllib.request.Request | None:
        if urllib.parse.urlsplit(newurl).scheme != urllib.parse.urlsplit(req.full_url).scheme:
            raise urllib.error.HTTPError(newurl, code, "redirect changes the scheme", headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


_opener = urllib.request.build_opener(_HttpsOnlyRedirects)


def http_fetch(url: str, max_bytes: int) -> bytes:
    """GET without credentials; raises NotFound on 404."""

    request = urllib.request.Request(  # noqa: S310 - scheme checked in UpdaterConfig
        url,
        headers={
            "User-Agent": "kamery-qnap-updater",
            "Accept": "application/vnd.github+json, application/octet-stream;q=0.9",
        },
    )
    try:
        with _opener.open(request, timeout=30) as response:
            data: bytes = response.read(max_bytes + 1)
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            raise NotFound(url) from exc
        raise
    if len(data) > max_bytes:
        raise ValueError(f"response larger than {max_bytes} bytes")
    return data


@dataclass(frozen=True)
class Release:
    tag: str
    manifest_url: str | None
    signature_url: str | None


def _release_from(data: object) -> Release | None:
    if not isinstance(data, dict) or data.get("draft") or not isinstance(data.get("tag_name"), str):
        return None
    listed = data.get("assets")
    assets = {
        a.get("name"): a.get("browser_download_url")
        for a in (listed if isinstance(listed, list) else [])
        if isinstance(a, dict)
    }
    manifest_url, signature_url = assets.get(MANIFEST_ASSET), assets.get(SIGNATURE_ASSET)
    return Release(
        str(data["tag_name"]),
        manifest_url if isinstance(manifest_url, str) else None,
        signature_url if isinstance(signature_url, str) else None,
    )


def latest_release(config: UpdaterConfig, fetch: Fetch) -> Release | None:
    """The newest release of the channel (None: no release yet).

    stable: GitHub's "latest" release (never a draft or a prerelease); test: the
    highest version among the recent releases, prereleases included."""

    base = f"{config.api_base}/repos/{config.repo}/releases"
    try:
        if config.channel == "stable":
            return _release_from(json.loads(fetch(f"{base}/latest", 512 * 1024)))
        listing = json.loads(fetch(f"{base}?per_page=30", 2 * 1024 * 1024))
    except NotFound:
        # GitHub answers 404 also for a private or missing repository: that is no
        # "up to date", or no update would ever arrive without anyone noticing
        try:
            fetch(f"{config.api_base}/repos/{config.repo}", 512 * 1024)
        except NotFound:
            raise NotFound(
                f"repozytorium {config.repo} nie istnieje albo nie jest publiczne"
            ) from None
        return None
    best: tuple[Version, Release] | None = None
    for item in listing if isinstance(listing, list) else []:
        release = _release_from(item)
        version = Version.maybe(release.tag.removeprefix("v")) if release else None
        if release and version and (best is None or version > best[0]):
            best = (version, release)
    return best[1] if best else None


@dataclass(frozen=True)
class SignedManifest:
    manifest: Manifest
    raw: bytes
    signature: bytes

    def to_json(self) -> Json:
        return {
            "version": str(self.manifest.version),
            "manifest": base64.b64encode(self.raw).decode(),
            "signature": base64.b64encode(self.signature).decode(),
        }


def reverify(pending: Json, keys: dict[str, Ed25519PublicKey], config: UpdaterConfig) -> Manifest:
    """The stored pending release, verified again before it is installed."""

    try:
        raw = base64.b64decode(pending["manifest"], validate=True)
        signature = base64.b64decode(pending["signature"], validate=True)
    except (KeyError, TypeError, ValueError) as exc:
        raise ManifestError("stored release is unreadable") from exc
    return verify_manifest(raw, signature, keys, config)


def fetch_manifest(
    config: UpdaterConfig, fetch: Fetch, keys: dict[str, Ed25519PublicKey]
) -> SignedManifest | None:
    release = latest_release(config, fetch)
    if release is None:
        return None
    if not release.manifest_url or not release.signature_url:
        raise ManifestError(f"release {release.tag} has no signed {MANIFEST_ASSET}")
    raw = fetch(release.manifest_url, MAX_ASSET_BYTES)
    signature = fetch(release.signature_url, MAX_SIGNATURE_BYTES)
    manifest = verify_manifest(raw, signature, keys, config)
    if release.tag != f"v{manifest.version}":
        raise ManifestError(f"release {release.tag} carries the manifest of {manifest.version}")
    return SignedManifest(manifest, raw, signature)


# --------------------------------------------------------------------------- Docker


class DockerError(RuntimeError):
    def __init__(self, status: int, message: str):
        super().__init__(f"Docker API {status}: {message}")
        self.status = status


class _UnixConnection(http.client.HTTPConnection):
    def __init__(self, path: str, timeout: float):
        super().__init__("localhost", timeout=timeout)
        self._path = path

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self._path)
        self.sock = sock


class Docker:
    """The few Docker Engine API calls the updater needs (unversioned paths)."""

    def __init__(self, socket_path: str):
        self.socket_path = socket_path

    @contextlib.contextmanager
    def _call(
        self,
        method: str,
        path: str,
        params: dict[str, Any] | None = None,
        body: object = None,
        timeout: float = 60,
    ) -> Iterator[http.client.HTTPResponse]:
        query = ""
        if params:
            query = "?" + urllib.parse.urlencode(
                {k: (json.dumps(v) if isinstance(v, dict) else v) for k, v in params.items()}
            )
        connection = _UnixConnection(self.socket_path, timeout)
        try:
            payload = None if body is None else json.dumps(body).encode()
            headers = {"Content-Type": "application/json"} if payload is not None else {}
            connection.request(method, path + query, body=payload, headers=headers)
            response = connection.getresponse()
            if response.status >= 400:
                raw = response.read(64 * 1024)
                try:
                    message = str(json.loads(raw).get("message", raw[:200]))
                except ValueError:
                    message = raw[:200].decode("utf-8", "replace")
                raise DockerError(response.status, message)
            yield response
        finally:
            connection.close()

    def request(
        self,
        method: str,
        path: str,
        params: dict[str, Any] | None = None,
        body: object = None,
        timeout: float = 60,
    ) -> Any:
        with self._call(method, path, params, body, timeout) as response:
            raw = response.read()
        return json.loads(raw) if raw.strip() else None

    # containers
    def containers(self, labels: dict[str, str], all_: bool = True) -> list[Json]:
        filters = {"label": [f"{k}={v}" for k, v in labels.items()]}
        result = self.request(
            "GET", "/containers/json", {"all": "1" if all_ else "0", "filters": filters}
        )
        return list(result or [])

    def inspect_container(self, ident: str) -> Json:
        return dict(self.request("GET", f"/containers/{_q(ident)}/json"))

    def create(self, name: str, body: Json) -> str:
        result = self.request("POST", "/containers/create", {"name": name}, body)
        return str(result["Id"])

    def start(self, ident: str) -> None:
        self.request("POST", f"/containers/{_q(ident)}/start")

    def stop(self, ident: str, timeout_s: int) -> None:
        try:
            self.request(
                "POST", f"/containers/{_q(ident)}/stop", {"t": timeout_s}, timeout=timeout_s + 30
            )
        except DockerError as exc:
            if exc.status != 304:  # already stopped
                raise

    def rename(self, ident: str, name: str) -> None:
        self.request("POST", f"/containers/{_q(ident)}/rename", {"name": name})

    def remove(self, ident: str, force: bool = False) -> None:
        try:
            self.request("DELETE", f"/containers/{_q(ident)}", {"force": "1" if force else "0"})
        except DockerError as exc:
            if exc.status != 404:
                raise

    def update(self, ident: str, body: Json) -> None:
        self.request("POST", f"/containers/{_q(ident)}/update", body=body)

    def connect(self, network: str, ident: str, endpoint: Json) -> None:
        self.request(
            "POST",
            f"/networks/{_q(network)}/connect",
            body={"Container": ident, "EndpointConfig": endpoint},
        )

    def wait(self, ident: str, timeout_s: float) -> int:
        result = self.request("POST", f"/containers/{_q(ident)}/wait", timeout=timeout_s)
        return int(result.get("StatusCode", -1))

    def logs(self, ident: str, tail: int = 40) -> str:
        with self._call(
            "GET",
            f"/containers/{_q(ident)}/logs",
            {"stdout": "1", "stderr": "1", "tail": str(tail)},
        ) as response:
            return demux_logs(response.read(256 * 1024))

    # images
    def inspect_image(self, ref: str) -> Json:
        return dict(self.request("GET", f"/images/{_q(ref)}/json"))

    def images(self, reference: str) -> list[Json]:
        return list(self.request("GET", "/images/json", {"filters": {"reference": [reference]}}))

    def pull(self, image: str, digest: str, timeout_s: float = 1800) -> None:
        """Pull image@digest; the progress stream must be read to the end."""

        # the form the official client sends: the API expects a digest as the tag
        params = {"fromImage": image, "tag": digest}
        with self._call("POST", "/images/create", params, timeout=timeout_s) as response:
            for line in response:
                if not line.strip():
                    continue
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                if isinstance(event, dict) and event.get("error"):
                    raise DockerError(500, str(event["error"])[:300])

    def tag(self, ref: str, repo: str, tag: str) -> None:
        self.request("POST", f"/images/{_q(ref)}/tag", {"repo": repo, "tag": tag})

    def remove_image(self, ref: str) -> None:
        self.request("DELETE", f"/images/{_q(ref)}")

    def info(self) -> Json:
        return dict(self.request("GET", "/info"))


def _q(value: str) -> str:
    return urllib.parse.quote(value, safe="")


def demux_logs(raw: bytes) -> str:
    """Docker's multiplexed log stream (8-byte frame headers) to text."""

    out: list[bytes] = []
    position = 0
    while (
        position + 8 <= len(raw)
        and raw[position] in (0, 1, 2)
        and raw[position + 1 : position + 4] == b"\0\0\0"
    ):
        size = int.from_bytes(raw[position + 4 : position + 8], "big")
        out.append(raw[position + 8 : position + 8 + size])
        position += 8 + size
    if position == 0:
        return raw.decode("utf-8", "replace")
    return b"".join(out).decode("utf-8", "replace")


# --------------------------------------------------------------------------- recreate


INHERITED_KEYS = (
    "Healthcheck",
    "WorkingDir",
    "User",
    "StopSignal",
    "ExposedPorts",
    "Volumes",
    "Shell",
    "OnBuild",
)
ENDPOINT_KEYS = ("IPAMConfig", "Links", "Aliases", "DriverOpts")


def create_body(container: Json, old_image: Json, new_ref: str, new_image_id: str) -> Json:
    """POST /containers/create body that recreates `container` from `new_ref`.

    Only what the container set itself is carried over; values equal to the old
    image's defaults are dropped so the new image's defaults apply (otherwise an
    environment default or health check changed in a new release would be
    frozen at the old value)."""

    config: Json = copy.deepcopy(container.get("Config") or {})
    defaults: Json = old_image.get("Config") or {}
    image_env = set(defaults.get("Env") or [])
    if config.get("Env") is not None:
        config["Env"] = [item for item in config["Env"] if item not in image_env]
    image_labels: dict[str, str] = defaults.get("Labels") or {}
    labels = {
        key: value
        for key, value in (config.get("Labels") or {}).items()
        if image_labels.get(key) != value
    }
    if COMPOSE_IMAGE_LABEL in labels:
        labels[COMPOSE_IMAGE_LABEL] = new_image_id
    config["Labels"] = labels
    for key in INHERITED_KEYS:
        if key in config and (config[key] or None) == (defaults.get(key) or None):
            del config[key]
    # an Entrypoint set at create time resets the image's Cmd, so Cmd may only be
    # left to the image when the Entrypoint is left to it too (Watchtower's rule)
    if (config.get("Entrypoint") or None) == (defaults.get("Entrypoint") or None):
        config.pop("Entrypoint", None)
        if (config.get("Cmd") or None) == (defaults.get("Cmd") or None):
            config.pop("Cmd", None)
    # legacy container-wide MAC address: rejected by newer daemons, never set here
    config.pop("MacAddress", None)
    config["Image"] = new_ref
    host: Json = copy.deepcopy(container.get("HostConfig") or {})
    mode = str(host.get("NetworkMode") or "")
    ident = str(container.get("Id") or "")
    if mode == "host" or mode.startswith("container:"):
        for key in ("Hostname", "Domainname", "ExposedPorts"):
            config.pop(key, None)
    elif ident and config.get("Hostname") == ident[:12]:
        config.pop("Hostname", None)  # the default: the new container gets its own
    body: Json = dict(config)
    body["HostConfig"] = host
    networks = extra_networks(container)
    if networks:
        first, endpoint = networks[0]
        body["NetworkingConfig"] = {"EndpointsConfig": {first: endpoint}}
    return body


def extra_networks(container: Json) -> list[tuple[str, Json]]:
    """User networks of a bridge-mode container with their endpoint settings."""

    mode = str((container.get("HostConfig") or {}).get("NetworkMode") or "")
    if mode in {"host", "none"} or mode.startswith("container:"):
        return []
    ident = str(container.get("Id") or "")
    found: list[tuple[str, Json]] = []
    networks = (container.get("NetworkSettings") or {}).get("Networks") or {}
    for name, settings in networks.items():
        endpoint = {k: copy.deepcopy(settings[k]) for k in ENDPOINT_KEYS if settings.get(k)}
        if "Aliases" in endpoint:
            endpoint["Aliases"] = [a for a in endpoint["Aliases"] if a != ident[:12]]
            if not endpoint["Aliases"]:
                del endpoint["Aliases"]
        found.append((str(name), endpoint))
    found.sort(key=lambda item: item[0] != mode)  # the HostConfig network first
    return found


def data_mount(container: Json, target: str = "/data") -> Json | None:
    for mount in container.get("Mounts") or []:
        if mount.get("Destination") != target:
            continue
        if mount.get("Type") == "volume" and mount.get("Name"):
            return {"Type": "volume", "Source": mount["Name"], "Target": target}
        if mount.get("Type") == "bind" and mount.get("Source"):
            return {"Type": "bind", "Source": mount["Source"], "Target": target}
    return None


# --------------------------------------------------------------------------- state


@dataclass
class State:
    bad_versions: list[str] = field(default_factory=list)
    bad_reasons: dict[str, str] = field(default_factory=dict)
    attempts: dict[str, int] = field(default_factory=dict)
    retry_after: str | None = None
    pending: Json | None = None
    operation: Json | None = None
    verified_image: str | None = None
    self_update_failed: str | None = None
    # containers of earlier versions that could not be removed at the time; only these
    # are removed later, never a container picked by its name
    leftovers: list[str] = field(default_factory=list)
    last_check_at: str | None = None
    last_update_at: str | None = None
    history: list[Json] = field(default_factory=list)

    @classmethod
    def load(cls, path: Path) -> State:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return cls()
        except ValueError:
            log(f"{path.name} unreadable, starting with an empty state")
            return cls()
        known = {k: data[k] for k in cls.__dataclass_fields__ if k in data}
        return cls(**known)

    def save(self, path: Path) -> None:
        write_json(path, self.__dict__)

    def remember(self, event: str, **details: object) -> None:
        self.history.append({"at": now_iso(), "event": event, **details})
        del self.history[:-30]


def write_json(path: Path, data: object) -> None:
    """Atomic and durable: after a power cut the file holds the old or the new content."""

    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.tmp")
    payload = (json.dumps(data, indent=2, ensure_ascii=False) + "\n").encode("utf-8")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(payload)
        handle.flush()
        os.fsync(handle.fileno())
    os.chmod(temporary, 0o644)
    os.replace(temporary, path)
    with contextlib.suppress(OSError):
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


# --------------------------------------------------------------------------- updater


class UpdateAborted(RuntimeError):
    """Stopped before the running service was touched; retried later."""


class NewContainerRejected(RuntimeError):
    """Docker refused to create, connect or start the new container."""


# everything a Docker API call can raise: an API error, a socket error or timeout,
# a broken HTTP response
DOCKER_ERRORS = (DockerError, OSError, http.client.HTTPException)


MAX_ATTEMPTS = 3
RETRY_S = 3600.0
# an interrupted operation that Docker does not let finish is tried again after
# 1, 2, 4 ... and at most 15 minutes
DEFER_MIN_S = 60.0
DEFER_MAX_S = 900.0
RESTORE_TRIES = 3
# steps after which the stable tag points at the new image
TAG_STEPS = frozenset({"renamed", "creating", "created", "starting", "started"})
REJECTED_SUFFIX = "-odrzucona"


class Updater:
    def __init__(
        self,
        config: UpdaterConfig,
        docker: Docker,
        fetch: Fetch = http_fetch,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
        now: Callable[[], datetime] = lambda: datetime.now().astimezone(),
        self_id: str | None = None,
    ):
        self.config = config
        self.docker = docker
        self.fetch = fetch
        self.clock = clock
        self.sleep = sleep
        self.now = now
        self.self_id = self_id if self_id is not None else os.environ.get("HOSTNAME", "")
        self.state_path = config.state_dir / "state.json"
        self.status_path = config.state_dir / "status.json"
        self.state = State.load(self.state_path)
        self.keys = load_keys(config.keys_dir)
        self.current: Version | None = None
        self.phase = "starting"
        self.message = "Uruchamianie aktualizatora."
        self.next_check_at: datetime | None = None
        self.project: str | None = None
        self.was_in_window = False
        self.recover_due = 0.0
        self.deferrals = 0
        self.handover_due: float | None = None  # a self-update Docker postponed
        self.successor_id: str | None = None  # the updater this one created last
        self.confirmed_at: float | None = None  # GitHub last named the pending release
        # False until start-up knows this container may act: not a previous updater
        # still handing over to its successor
        self.settled = False

    # ---- status
    def save(self) -> None:
        self.state.save(self.state_path)
        self.write_status()

    def write_status(self) -> None:
        """status.json only (read by the panel); touches no container and no state."""

        latest = (self.state.pending or {}).get("version")
        write_json(
            self.status_path,
            {
                "schema": 1,
                "updated_at": now_iso(),
                "auto_update": self.config.auto_update,
                "window": str(self.config.window) if self.config.window else "zawsze",
                "repo": self.config.repo,
                "keys": sorted(self.keys),
                "current": str(self.current) if self.current else None,
                "latest": latest,
                "phase": self.phase,
                "message": self.message,
                "last_check_at": self.state.last_check_at,
                "last_update_at": self.state.last_update_at,
                "next_check_at": (
                    self.next_check_at.isoformat(timespec="seconds") if self.next_check_at else None
                ),
            },
        )

    def persist(self) -> None:
        """Save state.json only: progress that must survive a power cut."""

        with contextlib.suppress(OSError):
            self.state.save(self.state_path)

    def report(self, phase: str, message: str) -> None:
        self.phase, self.message = phase, message
        log(f"[{phase}] {message}")
        self.save()

    # ---- discovery
    def own_container(self) -> Json | None:
        """This updater's container; None when HOSTNAME is not a container id. Any
        other Docker error is raised: start-up must not guess who it is."""

        if not self.self_id:
            return None
        try:
            return self.docker.inspect_container(self.self_id)
        except DockerError as exc:
            if exc.status == 404:
                return None
            raise

    def labels_scope(self) -> dict[str, str]:
        return {PROJECT_LABEL: self.project} if self.project else {}

    def find_main(self) -> Json:
        found = self.docker.containers({ROLE_LABEL: ROLE_MAIN, **self.labels_scope()})
        # not the previous version kept during an update, a rejected new one moved
        # aside, or anything recorded as left over
        live = [
            c
            for c in found
            if not _name(c).endswith(OLD_SUFFIX)
            and f"{REJECTED_SUFFIX}-" not in _name(c)
            and c.get("Id") not in self.state.leftovers
        ]
        if len(live) != 1:
            raise UpdateAborted(
                f"expected one container labelled {ROLE_LABEL}={ROLE_MAIN}, found {len(live)}"
            )
        return self.docker.inspect_container(str(live[0]["Id"]))

    def running_version(self, main: Json) -> Version | None:
        image = self.docker.inspect_image(str(main["Image"]))
        labels = (image.get("Config") or {}).get("Labels") or {}
        return Version.maybe(labels.get(VERSION_LABEL))

    # ---- check
    def check(self) -> None:
        self.state.last_check_at = now_iso()
        self.next_check_at = self.now() + timedelta(seconds=self.config.check_interval_s)
        try:
            main = self.find_main()
            self.current = self.running_version(main)
            signed = fetch_manifest(self.config, self.fetch, self.keys)
        except ManifestError as exc:
            self.state.pending = None
            self.report("error", f"Najnowsze wydanie odrzucone: {exc}.")
            return
        except (UpdateAborted, *DOCKER_ERRORS, ValueError, NotFound) as exc:
            self.report("error", f"Nie udało się sprawdzić aktualizacji: {exc}.")
            return
        self.decide(signed)

    def decide(self, signed: SignedManifest | None) -> None:
        current = self.current
        manifest = signed.manifest if signed else None
        if current is None:
            self.state.pending = None
            self.report("error", "Nie można odczytać wersji działającego obrazu.")
            return
        if signed is None or manifest is None or manifest.version <= current:
            self.state.pending = None
            if str(current) in self.state.bad_versions:
                reason = self.state.bad_reasons.get(str(current)) or "nie działała poprawnie"
                self.report(
                    "error",
                    f"Działa wersja {current}, którą aktualizator odrzucił ({reason}). "
                    "Sprawdź aplikację kamery w Container Station; aktualizator czeka "
                    "na nowsze wydanie.",
                )
                return
            self.report("up-to-date", f"Wersja {current} jest aktualna.")
            return
        version = str(manifest.version)
        if version in self.state.bad_versions:
            self.state.pending = None
            reason = self.state.bad_reasons.get(version) or "nie zainstalowała się poprawnie"
            self.report(
                "rolled-back",
                f"Wersja {version} nie będzie instalowana ({reason}); działa {current}. "
                "Aktualizator czeka na nowsze wydanie.",
            )
            return
        if manifest.min_version and current < manifest.min_version:
            self.state.pending = None
            self.report(
                "manual",
                f"Wersja {version} wymaga najpierw wersji {manifest.min_version} – "
                "zaktualizuj ręcznie według instrukcji wydania.",
            )
            return
        self.state.pending = signed.to_json()
        self.confirmed_at = self.clock()
        if not self.config.auto_update:
            self.report(
                "available",
                f"Dostępna wersja {version} (działa {current}). "
                "Automatyczna instalacja wyłączona (AUTO_UPDATE=false).",
            )
        elif self.config.window:
            self.report(
                "scheduled",
                f"Dostępna wersja {version}; instalacja w oknie {self.config.window}.",
            )
        else:
            self.report("scheduled", f"Dostępna wersja {version}; instalacja za chwilę.")

    def install_due(self) -> bool:
        if not (self.state.pending and self.config.auto_update):
            return False
        moment = self.now()
        retry_after = _parse_time(self.state.retry_after)
        if retry_after is not None and moment < retry_after:
            return False
        return self.config.window is None or self.config.window.contains(moment)

    def retry_later(self, message: str) -> None:
        """Not the release's fault (network, registry, disk, an interruption): try again
        in an hour, or in the next window, as often as it takes."""

        moment = self.now() + timedelta(seconds=RETRY_S)
        self.state.retry_after = moment.isoformat(timespec="seconds")
        self.report("error", f"{message} Ponowna próba po {moment.strftime('%H:%M')}.")

    def mark_bad(self, version: str, reason: str) -> None:
        if version not in self.state.bad_versions:
            self.state.bad_versions.append(version)
        self.state.bad_reasons[version] = reason[:300]
        self.state.pending = None

    def count_failure(self, version: str, message: str, reason: str) -> None:
        """The new container could not be created or started: retried at most MAX_ATTEMPTS times."""

        attempts = self.state.attempts.get(version, 0) + 1
        self.state.attempts[version] = attempts
        if attempts >= MAX_ATTEMPTS:
            self.mark_bad(version, reason)
            self.report(
                "error", f"{message} Po {attempts} próbach wersja {version} nie będzie instalowana."
            )
            return
        self.retry_later(message)

    def still_released(self, manifest: Manifest) -> bool:
        """A release seen some time ago (the evening before, before a failed attempt)
        may have been withdrawn since: GitHub is asked again, and nothing is installed
        while it cannot be asked."""

        if self.confirmed_at is not None and self.clock() - self.confirmed_at <= CONFIRM_MAX_AGE_S:
            return True
        version = str(manifest.version)
        try:
            signed = fetch_manifest(self.config, self.fetch, self.keys)
        except ManifestError as exc:
            self.state.pending = None
            self.report("error", f"Najnowsze wydanie odrzucone: {exc}.")
            return False
        except (*DOCKER_ERRORS, ValueError, NotFound) as exc:
            self.retry_later(
                f"Aktualizacja do {version} wstrzymana: nie udało się potwierdzić wydania "
                f"na GitHubie ({exc})."
            )
            return False
        latest = signed.manifest if signed else None
        if latest is None or latest.version != manifest.version or latest.digest != manifest.digest:
            log(f"release {version} is no longer the latest; not installing it")
            self.state.pending = None
            with contextlib.suppress(UpdateAborted, *DOCKER_ERRORS):
                self.current = self.running_version(self.find_main())
            self.decide(signed)  # a newer release, if any, is installed on the next pass
            return False
        self.confirmed_at = self.clock()
        return True

    # ---- install
    def install(self) -> bool:
        """Install the pending release; True when the new version is running."""

        try:
            manifest = reverify(self.state.pending or {}, self.keys, self.config)
        except ManifestError as exc:
            self.state.pending = None
            self.report("error", f"Zapamiętane wydanie odrzucone: {exc}.")
            return False
        version = str(manifest.version)
        if not self.still_released(manifest):
            return False
        try:
            main = self.find_main()
            if not (main.get("State") or {}).get("Running"):
                raise UpdateAborted("the main container is stopped; it is left alone")
            if (main.get("Config") or {}).get("Image") != self.config.stable_ref:
                raise UpdateAborted(
                    f"the main container uses {main['Config'].get('Image')}, "
                    f"not {self.config.stable_ref}; replace the application YAML first"
                )
            mount = data_mount(main)
            if mount is None:
                raise UpdateAborted("the main container has no /data volume")
            self.current = self.running_version(main)
            if self.current is None or manifest.version <= self.current:
                self.state.pending = None
                self.report("up-to-date", f"Wersja {self.current} jest aktualna.")
                return False
            old_image = self.docker.inspect_image(str(main["Image"]))
            self.remove_leftovers(main)
            self.name_must_be_free(_name(main) + OLD_SUFFIX)
            self.report("pulling", f"Pobieranie wersji {version}.")
            new_image = self.pull_verified(manifest)
            self.report("backup", "Kopia zapasowa danych przed aktualizacją.")
            backup = self.backup(str(old_image["Id"]), mount, main)
        except UpdateAborted as exc:
            self.retry_later(f"Aktualizacja do {version} wstrzymana: {exc}.")
            return False
        except DOCKER_ERRORS as exc:
            # pulling or the backup failed: nothing was touched, and nothing says the
            # release is broken (no network, registry down, disk full)
            self.retry_later(f"Aktualizacja do {version} nie powiodła się: {exc}.")
            return False
        operation: Json = {
            "version": version,
            "from_version": str(self.current),
            "name": _name(main),
            "old_id": main["Id"],
            "old_image": old_image["Id"],
            "new_image": new_image["Id"],
            "new_id": None,
            "backup": backup,
            "mount": mount,
            "stop_timeout": int((main.get("Config") or {}).get("StopTimeout") or 30),
            "step": "prepared",
        }
        self.state.operation = operation
        self.report("installing", f"Instalowanie wersji {version}.")
        try:
            self.swap(operation, main, old_image)
        except NewContainerRejected as exc:
            self.rollback(operation, str(exc), fault=True)
            return False
        except DOCKER_ERRORS as exc:
            # stopping, renaming or retagging the old version, or the socket failed:
            # not the release's fault
            self.rollback(operation, str(exc), fault=False)
            return False
        try:
            healthy, reason = self.wait_healthy(str(operation["new_id"]))
        except DOCKER_ERRORS as exc:
            # Docker stopped answering while the new version ran: unknown, so not
            # held against the release
            self.rollback(operation, f"Docker nie odpowiada: {exc}", fault=False)
            return False
        if not healthy:
            self.rollback(operation, reason, fault=True)
            return False
        self.finish(operation)
        return True

    def remove_leftovers(self, main: Json) -> None:
        """Remove the containers recorded as left behind (an old version whose removal
        failed after a good update, a rejected new one that could not be removed).
        Only while no operation runs, and never the live main container. Failures
        are kept for the next time."""

        if self.state.operation or not self.state.leftovers:
            return
        kept: list[str] = []
        for ident in self.state.leftovers:
            if ident == main.get("Id"):
                continue
            try:
                self.docker.remove(ident, force=True)  # 404 counts as removed
                log(f"removed the leftover container {ident[:12]}")
            except DOCKER_ERRORS as exc:
                log(f"the leftover container {ident[:12]} stays for now ({exc})")
                kept.append(ident)
        self.state.leftovers = kept
        self.persist()

    def name_must_be_free(self, name: str) -> None:
        """The old version is renamed to this during the swap."""

        try:
            self.docker.inspect_container(name)
        except DockerError as exc:
            if exc.status == 404:
                return
            raise
        raise UpdateAborted(
            f"nazwę {name} zajmuje kontener, którego aktualizator nie utworzył; usuń go "
            "w Container Station"
        )

    def pull_verified(self, manifest: Manifest) -> Json:
        self.docker.pull(self.config.image, manifest.digest)
        image = self.docker.inspect_image(f"{self.config.image}@{manifest.digest}")
        labels = (image.get("Config") or {}).get("Labels") or {}
        problems = []
        if labels.get(VERSION_LABEL) != str(manifest.version):
            problems.append("version label")
        if labels.get(REVISION_LABEL) != manifest.revision:
            problems.append("revision label")
        if labels.get(SOURCE_LABEL) != self.config.source_url:
            problems.append("source label")
        if image.get("Os") != "linux" or image.get("Architecture") != _arch(self.docker.info()):
            problems.append("platform")
        if problems:
            self.mark_bad(str(manifest.version), "obraz nie zgadza się z podpisanym wydaniem")
            raise UpdateAborted(
                "the pulled image does not match the signed release (" + ", ".join(problems) + ")"
            )
        self.docker.tag(str(image["Id"]), self.config.image, str(manifest.version))
        return image

    def run_helper(self, image_id: str, mount: Json, user: str, args: list[str]) -> None:
        name = f"kamery-aktualizator-pomocnik-{os.getpid()}-{int(time.time())}"
        body: Json = {
            "Image": image_id,
            "Cmd": ["python", "-m", "backend.app.updater", *args],
            "User": user,
            "Env": ["PYTHONDONTWRITEBYTECODE=1"]
            + ([f"TZ={os.environ['TZ']}"] if os.environ.get("TZ") else []),
            "Labels": {ROLE_LABEL: ROLE_HELPER, **self.labels_scope()},
            "HostConfig": {
                "Mounts": [mount],
                "NetworkMode": "none",
                "ReadonlyRootfs": True,
                "CapDrop": ["ALL"],
                "SecurityOpt": ["no-new-privileges:true"],
                "Tmpfs": {"/tmp": "size=16m"},  # noqa: S108 - tmpfs in the helper
            },
        }
        helper = self.docker.create(name, body)
        try:
            self.docker.start(helper)
            code = self.docker.wait(helper, 900)
            if code != 0:
                output = self.docker.logs(helper, 20).strip()
                raise OSError(f"helper {args[0]} exited with {code}: {output[-500:]}")
        finally:
            self.docker.remove(helper, force=True)

    def backup(self, image_id: str, mount: Json, main: Json) -> str:
        user = str((main.get("Config") or {}).get("User") or "10001:10001")
        stamp = self.now().strftime("%Y%m%d-%H%M%S")
        path = f"/data/{BACKUP_DIR}/kopie/kamery-{self.current or 'nieznana'}-{stamp}.tar.gz"
        self.run_helper(image_id, mount, user, ["backup", path])
        return path

    def swap(self, operation: Json, main: Json, old_image: Json) -> None:
        name = str(operation["name"])
        self.docker.stop(str(operation["old_id"]), int(operation["stop_timeout"]))
        operation["step"] = "stopped"
        self.save()
        self.docker.rename(str(operation["old_id"]), name + OLD_SUFFIX)
        operation["step"] = "renamed"
        self.save()
        self.docker.tag(str(operation["new_image"]), self.config.image, STABLE_TAG)
        body = create_body(main, old_image, self.config.stable_ref, str(operation["new_image"]))
        operation["step"] = "creating"
        self.save()
        try:
            operation["new_id"] = self.docker.create(name, body)
            operation["step"] = "created"
            self.save()
            for network, endpoint in extra_networks(main)[1:]:
                self.docker.connect(network, str(operation["new_id"]), endpoint)
            operation["step"] = "starting"
            self.save()
            self.docker.start(str(operation["new_id"]))
        except DockerError as exc:
            raise NewContainerRejected(str(exc)) from exc
        operation["step"] = "started"
        self.save()

    def inspect_patiently(self, ident: str) -> Json:
        """inspect_container, retried: one slow answer from a busy NAS is no verdict."""

        error: Exception | None = None
        for attempt in range(3):
            if attempt:
                self.sleep(5)
            try:
                return self.docker.inspect_container(ident)
            except DockerError as exc:
                if exc.status == 404:
                    raise
                error = exc
            except (OSError, http.client.HTTPException) as exc:
                error = exc
        assert error is not None
        raise error

    def wait_healthy(self, ident: str) -> tuple[bool, str]:
        """(True, _) once healthy and through the trial period; (False, reason) when the
        new container failed. Raises a DOCKER_ERRORS error when Docker does not answer."""

        deadline = self.clock() + self.config.health_timeout_s
        info = self.inspect_patiently(ident)
        restarts = int(info.get("RestartCount") or 0)
        while True:
            state = info.get("State") or {}
            health = (state.get("Health") or {}).get("Status")
            if not state.get("Running") or int(info.get("RestartCount") or 0) != restarts:
                return False, f"the new container stopped (exit code {state.get('ExitCode')})"
            if health == "unhealthy":
                return False, "the new container reports unhealthy"
            if health in (None, "none", "healthy"):
                break
            if self.clock() >= deadline:
                return False, f"not healthy after {self.config.health_timeout_s:.0f} s"
            self.sleep(5)
            info = self.inspect_patiently(ident)
        soak_end = self.clock() + self.config.soak_s
        while self.clock() < soak_end:
            self.sleep(5)
            info = self.inspect_patiently(ident)
            state = info.get("State") or {}
            if not state.get("Running") or int(info.get("RestartCount") or 0) != restarts:
                return False, "the new container stopped during the trial period"
            if (state.get("Health") or {}).get("Status") == "unhealthy":
                return False, "the new container became unhealthy during the trial period"
        return True, "healthy"

    def finish(self, operation: Json) -> None:
        """The new version passed: record that first; removing the old container and
        old images is clean-up whose failure changes nothing."""

        operation["step"] = "healthy"
        version = str(operation["version"])
        self.current = Version.parse(version)
        self.state.operation = None
        self.deferrals, self.recover_due = 0, 0.0
        self.state.pending = None
        self.state.retry_after = None
        self.state.verified_image = str(operation["new_image"])
        self.state.attempts.pop(version, None)
        self.state.last_update_at = now_iso()
        self.state.remember("updated", version=version, previous=operation.get("from_version"))
        # recorded in the same save as the cleared operation: a crash before its
        # removal leaves it to remove_leftovers, never in the way of the next update
        old_id = str(operation["old_id"])
        if old_id not in self.state.leftovers:
            self.state.leftovers.append(old_id)
        self.report("updated", f"Zaktualizowano do wersji {version}.")
        try:
            self.docker.remove(old_id, force=True)
        except DOCKER_ERRORS as exc:
            log(f"the previous version's container stays for now ({exc}); removed later")
        else:
            self.state.leftovers.remove(old_id)
            self.persist()
        self.prune({str(operation["new_image"]), str(operation["old_image"])})

    def rollback(self, operation: Json, reason: str, fault: bool) -> bool:
        """Put the previous version back; True once it runs again under its own name.

        Never raises for Docker errors, and every step can be repeated. What is done
        is saved as it happens (operation["rollback"]: reason, fault, whether the new
        version ran, whether the data was restored). The operation is cleared only
        when the end state is checked: the previous container holds the name and
        runs, and the stable tag points at it again. Otherwise it stays recorded and
        tick() redoes the rollback later, so a half-done rollback is never reported
        as done and nothing it left behind is mistaken for clean-up.

        fault: the release itself failed (it ran and was unhealthy or stopped, or its
        container could not be created or started); False for an interruption."""

        record = operation.get("rollback")
        if not isinstance(record, dict):
            record = {"reason": reason, "fault": fault}
            operation["rollback"] = record
        reason, fault = str(record.get("reason") or reason), bool(record.get("fault"))
        record["passes"] = int(record.get("passes") or 0) + 1
        version = str(operation["version"])
        step = str(operation.get("step"))
        name = str(operation["name"])
        old_id = str(operation["old_id"])
        log(f"rolling back {version} (step {step}, pass {record['passes']}): {reason}")
        ran = bool(record.get("ran")) or step == "started"
        try:
            self.docker.inspect_container(old_id)
        except DockerError as exc:
            if exc.status == 404:
                return self.abandon(operation, record, ran)
            return self.defer(f"Docker nie odpowiada ({exc})")
        except (OSError, http.client.HTTPException) as exc:
            return self.defer(f"Docker nie odpowiada ({exc})")

        # the new container, also one created but never recorded (crash right after create)
        doomed = [str(operation["new_id"])] if operation.get("new_id") else []
        with contextlib.suppress(*DOCKER_ERRORS):
            holder = str(self.docker.inspect_container(name).get("Id") or "")
            if holder and holder != old_id and holder not in doomed:
                doomed.append(holder)
        # decided, and saved, before anything that shows it is removed: a container
        # Docker cannot describe now is never removed unseen
        for ident in doomed:
            try:
                info = self.inspect_patiently(ident)
            except DockerError as exc:
                if exc.status == 404:
                    continue  # already gone (an earlier pass): the record decides
                return self.defer(f"Docker nie odpowiada ({exc})")
            except (OSError, http.client.HTTPException) as exc:
                return self.defer(f"Docker nie odpowiada ({exc})")
            started = str((info.get("State") or {}).get("StartedAt") or "")
            ran = ran or (step == "starting" and not started.startswith("0001-"))
            if record["passes"] == 1:
                with contextlib.suppress(*DOCKER_ERRORS):
                    print(self.docker.logs(ident, 30), flush=True)
        record["ran"] = ran
        self.persist()

        for ident in doomed:
            self.discard(ident, name)
        if step in TAG_STEPS:
            with contextlib.suppress(*DOCKER_ERRORS):
                self.docker.tag(str(operation["old_image"]), self.config.image, STABLE_TAG)
        stop_timeout = int(operation.get("stop_timeout") or 30)
        if ran and not record.get("restored"):
            self.restore_data(operation, record, stop_timeout)
            if not record.get("restored"):
                # the previous version is not started on data the new one may have changed
                return self.defer("przywrócenie danych z kopii jeszcze się nie udało")
        with contextlib.suppress(*DOCKER_ERRORS):
            if _name(self.docker.inspect_container(old_id)) != name:
                self.docker.rename(old_id, name)
        problem = self.start_old(old_id, stop_timeout) or self.rollback_problem(operation)
        if problem:
            return self.defer(problem)

        self.state.operation = None
        self.deferrals = 0
        self.state.remember("rolled-back", version=version, reason=reason)
        notes: list[str] = []
        if record.get("restored") is True:
            notes.append("dane przywrócone z kopii")
        elif record.get("restored") == "failed":
            notes.append(
                f"przywrócenie danych nie powiodło się ({record.get('restore_error')}); "
                f"kopia: {operation.get('backup')}"
            )
        detail = ("; " + "; ".join(notes)) if notes else ""
        message = (
            f"Wersja {version} nie zainstalowała się ({reason}); "
            f"działa znowu wersja {operation.get('from_version') or 'poprzednia'}{detail}."
        )
        if fault and ran:
            # the reason stays in the panel after later checks; so does a failed restore
            self.mark_bad(version, f"po uruchomieniu: {reason}{detail}")
            self.state.retry_after = None
            self.report("rolled-back", message)
        elif fault:
            self.count_failure(version, message, f"nie dało się jej uruchomić: {reason}")
        else:
            self.retry_later(message)
        return True

    def discard(self, ident: str, name: str) -> None:
        """Remove a rejected new container. If Docker refuses, at least free the name
        for the previous version, and record the container for later removal."""

        with contextlib.suppress(*DOCKER_ERRORS):
            self.docker.stop(ident, 20)
        try:
            self.docker.remove(ident, force=True)  # 404 counts as removed
            return
        except DOCKER_ERRORS as exc:
            log(f"could not remove the new container {ident[:12]} ({exc}); moving it aside")
        with contextlib.suppress(*DOCKER_ERRORS):
            if _name(self.docker.inspect_container(ident)) == name:
                self.docker.rename(ident, f"{name}{REJECTED_SUFFIX}-{ident[:12]}")
        if ident not in self.state.leftovers:
            self.state.leftovers.append(ident)
        self.persist()

    def restore_data(self, operation: Json, record: Json, stop_timeout: int) -> None:
        """Restore the pre-update backup, with nothing running on the volume. Marked
        in the record (and saved) once done, so a redone rollback never restores over
        data the previous version has written since. Given up after RESTORE_TRIES."""

        old_id = str(operation["old_id"])
        tries = int(record.get("restore_tries") or 0) + 1
        record["restore_tries"] = tries
        try:
            # also when the previous version runs again (a redone rollback, a reboot)
            self.docker.stop(old_id, stop_timeout)
            old = self.docker.inspect_container(old_id)
            if (old.get("State") or {}).get("Running"):
                raise DockerError(409, "the previous version is still running")
            user = str((old.get("Config") or {}).get("User") or "10001:10001")
            self.run_helper(
                str(operation["old_image"]),
                operation["mount"],
                user,
                ["restore", str(operation["backup"])],
            )
        except DOCKER_ERRORS as exc:
            log(f"restoring the backup failed (try {tries}): {exc}")
            if tries >= RESTORE_TRIES:
                record["restored"] = "failed"
                record["restore_error"] = str(exc)[:200]
        else:
            record["restored"] = True
        self.persist()

    def rollback_problem(self, operation: Json) -> str | None:
        """None when the previous version is back in place; else what is still wrong."""

        name = str(operation["name"])
        try:
            holder = self.docker.inspect_container(name)
        except DockerError as exc:
            return f"nie ma kontenera {name}" if exc.status == 404 else f"Docker: {exc}"
        except (OSError, http.client.HTTPException) as exc:
            return f"Docker nie odpowiada ({exc})"
        if holder.get("Id") != operation["old_id"]:
            return f"nazwę {name} wciąż zajmuje inny kontener"
        if not (holder.get("State") or {}).get("Running"):
            return "poprzednia wersja nie działa"
        if str(operation.get("step")) in TAG_STEPS:
            try:
                stable = str(self.docker.inspect_image(self.config.stable_ref).get("Id") or "")
            except DOCKER_ERRORS as exc:
                return f"Docker: {exc}"
            if stable != operation["old_image"]:
                return f"{self.config.stable_ref} nie wskazuje poprzedniej wersji"
        return None

    def defer(self, problem: str) -> bool:
        """Leave the interrupted operation recorded; tick() tries again later."""

        delay = min(DEFER_MAX_S, DEFER_MIN_S * 2 ** min(self.deferrals, 10))
        self.deferrals += 1
        self.recover_due = self.clock() + delay
        operation = self.state.operation or {}
        if isinstance(operation.get("rollback"), dict):
            what = f"Przywracanie wersji {operation.get('from_version') or 'poprzedniej'}"
        else:
            what = f"Dokończenie aktualizacji do wersji {operation.get('version')}"
        self.report(
            "error",
            f"{what} jeszcze się nie udało ({problem}); ponowna próba za "
            f"{max(1, round(delay / 60))} min.",
        )
        return False

    def abandon(self, operation: Json, record: Json, ran: bool) -> bool:
        """The previous container no longer exists (removed or recreated by hand):
        no container is touched. A release that ran and failed is still rejected,
        and the stable tag goes back to the previous image, so Edytuj -> Zapisz in
        Container Station brings the previous version back."""

        version = str(operation["version"])
        reason = str(record.get("reason") or "")
        previous = operation.get("from_version") or "poprzedniej"
        self.state.operation = None
        self.deferrals = 0
        self.state.remember("rollback-abandoned", version=version, reason=reason)
        if record.get("fault") and ran:
            back = False
            if str(operation.get("step")) in TAG_STEPS:
                with contextlib.suppress(*DOCKER_ERRORS):
                    self.docker.tag(str(operation["old_image"]), self.config.image, STABLE_TAG)
                    back = True
            how = (
                f"aby wrócić do wersji {previous}, w Container Station wybierz w aplikacji "
                "kamery Edytuj → Zapisz"
                if back
                else "zainstaluj poprzednią wersję ręcznie według instrukcji"
            )
            detail = (
                f"kontenera poprzedniej wersji już nie ma; {how}; kopia danych sprzed "
                f"aktualizacji: {operation.get('backup')}"
            )
            # kept in the panel by decide() while this version runs
            self.mark_bad(version, f"po uruchomieniu: {reason}; {detail}")
            self.report("error", f"Wersja {version} nie działa poprawnie ({reason}); {detail}.")
            return False
        self.report(
            "error",
            f"Wersja {version} nie zainstalowała się ({reason}), a kontenera poprzedniej "
            "wersji już nie ma – sprawdź aplikację kamery w Container Station.",
        )
        return False

    def start_old(self, old_id: str, stop_timeout: int) -> str | None:
        """Start the previous version and make sure it runs; the problem, or None.

        A stop already under way (the updater died during swap) is waited for first:
        Docker answers a start during the grace period with 304, and the stop then
        completes, leaving the app down."""

        with contextlib.suppress(*DOCKER_ERRORS):
            self.docker.stop(old_id, stop_timeout)
        problem: str | None = "nie wystartowała"
        for attempt in range(3):
            if attempt:
                self.sleep(5)
            try:
                self.docker.start(old_id)
            except DockerError as exc:
                if exc.status != 304:  # 304: it is already running
                    problem = str(exc)
                    continue
            except (OSError, http.client.HTTPException) as exc:
                problem = str(exc)
                continue
            try:
                if (self.docker.inspect_container(old_id).get("State") or {}).get("Running"):
                    return None
            except DOCKER_ERRORS as exc:
                problem = str(exc)
        return problem

    def wait_running(self, ident: str) -> Json:
        """After a reboot Docker may start the new container after the updater: wait
        for it (bounded) unless it never ran or has no restart policy."""

        deadline = self.clock() + min(self.config.health_timeout_s, 180.0)
        while True:
            info = self.inspect_patiently(ident)
            state = info.get("State") or {}
            if state.get("Running"):
                return info
            policy = ((info.get("HostConfig") or {}).get("RestartPolicy") or {}).get("Name")
            never_ran = str(state.get("StartedAt") or "").startswith("0001-")
            if never_ran or policy in (None, "", "no") or self.clock() >= deadline:
                return info
            self.sleep(5)

    def recover(self) -> None:
        """Finish or undo an operation interrupted by a restart of the updater."""

        operation = self.state.operation
        if not operation:
            return
        step = operation.get("step")
        log(f"found an interrupted update to {operation.get('version')} (step {step})")
        if isinstance(operation.get("rollback"), dict):
            self.rollback(operation, "", fault=False)  # redone with the saved reason
            return
        if step == "healthy":
            self.finish(operation)
            return
        new_id = operation.get("new_id")
        if new_id and step in {"starting", "started"}:
            try:
                info = self.wait_running(str(new_id))
            except DockerError as exc:
                if exc.status != 404:
                    self.defer(f"Docker nie odpowiada ({exc})")
                    return
                info = {}
            except (OSError, http.client.HTTPException) as exc:
                # nothing is decided while Docker does not answer
                self.defer(f"Docker nie odpowiada ({exc})")
                return
            if (info.get("State") or {}).get("Running"):
                operation["step"] = "started"
                try:
                    healthy, reason = self.wait_healthy(str(new_id))
                except DOCKER_ERRORS as exc:
                    # silence is no verdict on the new version: the next pass decides
                    self.defer(f"Docker nie odpowiada ({exc})")
                    return
                if healthy:
                    self.finish(operation)
                else:
                    self.rollback(operation, reason, fault=True)
                return
        # also "prepared": the stop may have gone through, and a container stopped
        # through the API is not restarted by its restart policy
        self.rollback(operation, "the update was interrupted by a restart", fault=False)

    def prune(self, keep: set[str]) -> None:
        with contextlib.suppress(*DOCKER_ERRORS):
            for image in self.docker.images(self.config.image):
                ident = str(image.get("Id"))
                if ident not in keep:
                    with contextlib.suppress(*DOCKER_ERRORS):
                        self.docker.remove_image(ident)

    # ---- self update
    @property
    def ready_path(self) -> Path:
        return self.config.state_dir / "ready.json"

    def resume_handover(self, me: Json) -> bool:
        """This container is the previous updater (renamed during a self-update) and
        was started again, e.g. by a power cut during the handover. It must never act
        alongside its successor: True when the successor took over and this one ends.

        Successor running and ready: this one stops for good. Successor failing: it is
        removed and this one takes the name back. Successor created but never started
        (power cut between create and start) or never created: this one takes the name
        back and the handover is simply redone. Any Docker error propagates: start-up
        then fails and run_forever exits so Docker starts this container again."""

        name = _name(me)
        base = name[: -len(OLD_SUFFIX)]
        successor: Json | None = None
        try:
            successor = self.docker.inspect_container(base)
        except DockerError as exc:
            if exc.status != 404:
                raise
        failed_image: str | None = None
        if successor and successor.get("Id") != me["Id"]:
            new_id = str(successor["Id"])
            state = successor.get("State") or {}
            never_ran = not state.get("Running") and str(state.get("StartedAt") or "").startswith(
                "0001-"
            )
            if never_ran:
                log("the new updater was created but never started; it is replaced again later")
            else:
                log("found the updater that replaced this one; waiting for it to report ready")
                try:
                    self.wait_ready(new_id)
                except DOCKER_ERRORS as exc:
                    log(f"the new updater does not work ({exc}); keeping this one")
                    failed_image = str(successor.get("Image") or "") or None
                else:
                    with contextlib.suppress(*DOCKER_ERRORS):
                        self.docker.update(str(me["Id"]), {"RestartPolicy": {"Name": "no"}})
                    log("the new updater took over; this one ends")
                    return True
            self.docker.remove(new_id, force=True)
        self.docker.rename(str(me["Id"]), base)
        me["Name"] = "/" + base
        # the successor may have saved state while it ran: start from what is on disk
        self.state = State.load(self.state_path)
        if failed_image:
            self.state.self_update_failed = failed_image
        self.save()
        return False

    def cleanup_old_updaters(self, me: Json | None) -> None:
        """Remove the previous updater once it ended. Never raises: whatever stays is
        removed at the next start."""

        if me is None:
            return  # without knowing which container is this one, nothing is removed
        try:
            found = self.docker.containers({ROLE_LABEL: ROLE_UPDATER, **self.labels_scope()})
        except DOCKER_ERRORS as exc:
            log(f"could not list the updater containers ({exc}); cleaned up later")
            return
        for item in found:
            if item["Id"] == me["Id"] or not _name(item).endswith(OLD_SUFFIX):
                continue
            deadline = self.clock() + 120
            while item.get("State") == "running" and self.clock() < deadline:
                self.sleep(2)
                try:
                    listing = self.docker.containers({ROLE_LABEL: ROLE_UPDATER})
                except DOCKER_ERRORS:
                    continue
                matches = [c for c in listing if c["Id"] == item["Id"]]
                item = matches[0] if matches else {"Id": item["Id"], "State": "gone"}
            try:
                self.docker.remove(str(item["Id"]), force=True)
            except DOCKER_ERRORS as exc:
                log(f"the previous updater container stays for now ({exc})")
                continue
            log("removed the previous updater container")

    def self_update(self) -> bool:
        """Replace this container with one from the image this updater installed and
        verified (True: this one ends). Anything else the stable tag may point at (a
        manual import, a pull) is never run with the Docker socket from here."""

        try:
            me = self.own_container()
            if not me or (me.get("Config") or {}).get("Image") != self.config.stable_ref:
                return False
            if _name(me).endswith(OLD_SUFFIX):
                if not self.settled:
                    return False  # a predecessor at start-up; resume_handover decides
                # this updater's own rename back failed while Docker was silent
                if not self.reclaim_name(me):
                    self.handover_due = self.clock() + RETRY_HANDOVER_S
                    return False
            target = self.docker.inspect_image(self.config.stable_ref)
            own_image = self.docker.inspect_image(str(me["Image"]))
        except DOCKER_ERRORS as exc:
            log(f"self-update postponed: Docker did not answer ({exc})")
            self.handover_due = self.clock() + RETRY_HANDOVER_S
            return False
        self.handover_due = None
        target_id = str(target["Id"])
        if me.get("Image") == target_id or self.state.self_update_failed == target_id:
            return False
        if target_id != self.state.verified_image:
            log("the stable tag points at an image this updater did not verify; not switching")
            return False
        own_version = Version.maybe(
            ((own_image.get("Config") or {}).get("Labels") or {}).get(VERSION_LABEL)
        )
        new_version = Version.maybe(
            ((target.get("Config") or {}).get("Labels") or {}).get(VERSION_LABEL)
        )
        if new_version is None or (own_version is not None and new_version < own_version):
            log("the stable image is older than this updater; not switching")
            return False
        name = _name(me)
        log("replacing the updater with the new version")
        new_id: str | None = None
        try:
            with contextlib.suppress(FileNotFoundError):
                self.ready_path.unlink()
            self.docker.rename(str(me["Id"]), name + OLD_SUFFIX)
            new_id = self.docker.create(
                name, create_body(me, own_image, self.config.stable_ref, target_id)
            )
            self.successor_id = new_id
            for network, endpoint in extra_networks(me)[1:]:
                self.docker.connect(network, new_id, endpoint)
            self.docker.start(new_id)
            self.wait_ready(new_id)
            self.docker.update(str(me["Id"]), {"RestartPolicy": {"Name": "no"}})
            return True
        except DOCKER_ERRORS as exc:
            log(f"self-update failed, keeping this updater: {exc}")
            if new_id:
                with contextlib.suppress(*DOCKER_ERRORS):
                    self.docker.remove(new_id, force=True)
            named_back = False
            with contextlib.suppress(*DOCKER_ERRORS):
                self.docker.rename(str(me["Id"]), name)
                named_back = True
            # the new updater may have saved state while it ran
            self.state = State.load(self.state_path)
            if isinstance(exc, DockerError):
                self.state.self_update_failed = target_id  # it did not run properly
            if not named_back or not isinstance(exc, DockerError):
                # Docker went silent, or this updater still has the old name: tried
                # again later (reclaim_name takes the name back first)
                self.handover_due = self.clock() + RETRY_HANDOVER_S
            self.save()
            return False

    def reclaim_name(self, me: Json) -> bool:
        """Take the updater name back after a handover that failed half-way: a
        successor this updater created, or one that never ran, is removed first."""

        base = _name(me)[: -len(OLD_SUFFIX)]
        try:
            other: Json | None = self.docker.inspect_container(base)
        except DockerError as exc:
            if exc.status != 404:
                raise
            other = None
        if other and other.get("Id") != me["Id"]:
            state = other.get("State") or {}
            never_ran = not state.get("Running") and str(state.get("StartedAt") or "").startswith(
                "0001-"
            )
            if other.get("Id") != self.successor_id and not never_ran:
                log(f"the name {base} is taken by a running updater; it takes over")
                return False
            self.docker.remove(str(other["Id"]), force=True)
        self.docker.rename(str(me["Id"]), base)
        me["Name"] = "/" + base
        log("took the updater name back")
        return True

    def wait_ready(self, new_id: str) -> None:
        """The new updater must get through its start-up (recovery and a first check)
        and say so in ready.json; a crash or a restart before that fails the handover."""

        deadline = self.clock() + SELF_READY_WAIT_S
        while True:
            self.sleep(5)
            info = self.docker.inspect_container(new_id)
            state = info.get("State") or {}
            if (
                not state.get("Running")
                or state.get("Restarting")
                or int(info.get("RestartCount") or 0)
            ):
                raise DockerError(500, "the new updater does not stay running")
            with contextlib.suppress(OSError, ValueError):
                ready = json.loads(self.ready_path.read_text(encoding="utf-8"))
                if isinstance(ready, dict) and ready.get("container") == new_id:
                    return
            if self.clock() >= deadline:
                raise DockerError(504, "the new updater did not report ready")

    # ---- loop
    def start(self) -> bool:
        """Start-up work; True when this updater handed over to a new one."""

        me = self.own_container()
        self.project = (((me or {}).get("Config") or {}).get("Labels") or {}).get(PROJECT_LABEL)
        if me and _name(me).endswith(OLD_SUFFIX) and self.resume_handover(me):
            return True
        self.settled = True
        # alive from here on: a restarted predecessor's start-up error must not
        # overwrite this updater's status (run_forever)
        heartbeat(self.config.state_dir)
        self.recover()
        if not self.state.operation:
            with contextlib.suppress(UpdateAborted, *DOCKER_ERRORS):
                main = self.find_main()
                if (main.get("State") or {}).get("Running"):
                    self.remove_leftovers(main)
        self.check()
        self.was_in_window = bool(self.config.window and self.config.window.contains(self.now()))
        # the updater that started this one (self-update) waits for this file
        write_json(
            self.ready_path, {"container": (me or {}).get("Id") or self.self_id, "at": now_iso()}
        )
        self.cleanup_old_updaters(me)
        return self.self_update()

    def tick(self, due: float) -> tuple[float, bool]:
        """One pass of the loop: (next check time, True when this updater must end)."""

        heartbeat(self.config.state_dir)
        if self.state.operation:
            # left by an error or by Docker not answering in an earlier pass: finish or
            # undo it before anything else, at a growing interval
            verified = self.state.verified_image
            if self.clock() >= self.recover_due:
                self.recover()
            if self.state.operation:
                return due, False
            if self.state.verified_image != verified:
                return due, self.self_update()  # finished: the new updater takes over
        if self.handover_due is not None and self.clock() >= self.handover_due:
            self.handover_due = None
            if self.self_update():
                return due, True
        in_window = bool(self.config.window and self.config.window.contains(self.now()))
        opened, self.was_in_window = in_window and not self.was_in_window, in_window
        if self.clock() >= due or opened:
            # also when the install window opens, so a release published since the
            # last check is installed tonight, not a day later
            self.check()
            due = self.clock() + self.config.check_interval_s
        if self.install_due() and self.install():
            return due, self.self_update()
        return due, False

    def fault(self, exc: BaseException) -> None:
        """An unexpected error: report it and carry on (no crash loop).

        An operation under way is left recorded: recover() finishes or undoes it
        from what Docker shows (tick(), at a growing interval). The error itself says
        nothing about the new version, so it is never the reason to undo a good one."""

        traceback.print_exception(exc)
        if self.state.operation:
            delay = min(DEFER_MAX_S, DEFER_MIN_S * 2 ** min(self.deferrals, 10))
            self.deferrals += 1
            self.recover_due = self.clock() + delay
        with contextlib.suppress(Exception):
            self.report("error", f"Błąd aktualizatora: {exc}.")

    def run_forever(self) -> None:
        # the loop starts only after start-up went through: until then a successor
        # has not said it is ready, and its predecessor may still be waiting for it
        while True:
            try:
                if self.start():
                    return
                break
            except Exception as exc:  # noqa: BLE001 - keep the updater alive
                if not self.settled:
                    # not known yet whether this is a previous updater still handing
                    # over: it must not act; Docker's restart policy runs it again
                    traceback.print_exception(exc)
                    log("start-up failed before the handover was settled; exiting")
                    # status.json only, and only when no other updater is alive (its
                    # heartbeat is fresh): no state is saved before the handover is
                    # settled, and a working successor's status is not overwritten
                    self.phase = "error"
                    self.message = (
                        f"Aktualizator nie może wystartować ({exc}); Docker uruchomi go "
                        "ponownie za chwilę."
                    )
                    with contextlib.suppress(Exception):
                        if check_health(self.config.state_dir) != 0:
                            self.write_status()
                    self.sleep(30)
                    raise SystemExit(3) from exc
                self.fault(exc)
                self.sleep(60)
        due = self.clock() + self.config.check_interval_s
        while True:
            try:
                due, handed_over = self.tick(due)
            except Exception as exc:  # noqa: BLE001 - keep the loop alive
                self.fault(exc)
                due, handed_over = self.clock() + RETRY_S, False
            if handed_over:
                return
            self.sleep(TICK_S)


def _name(container: Json) -> str:
    if container.get("Name"):
        return str(container["Name"]).lstrip("/")
    names = container.get("Names") or [""]
    return str(names[0]).lstrip("/")


def _parse_time(value: object) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        moment = datetime.fromisoformat(value)
    except ValueError:
        return None
    return moment if moment.tzinfo else moment.astimezone()


def _arch(info: Json) -> str:
    machine = str(info.get("Architecture") or "")
    return {"x86_64": "amd64", "aarch64": "arm64", "armv7l": "arm"}.get(machine, machine)


def heartbeat(state_dir: Path) -> None:
    path = state_dir / "heartbeat"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(now_iso() + "\n", encoding="utf-8")


# --------------------------------------------------------------------------- helper commands


def _members(data: Path) -> Iterator[Path]:
    for entry in sorted(data.iterdir()):
        if entry.name != BACKUP_DIR:
            yield entry


def _walk(data: Path) -> Iterator[Path]:
    """Every path to archive, parents first; entries that vanish meanwhile are skipped
    (the application keeps running, and writes its files atomically, during the backup)."""

    for top in _members(data):
        yield top
        if top.is_dir() and not top.is_symlink():
            with contextlib.suppress(FileNotFoundError):
                yield from sorted(top.rglob("*"))


def make_backup(data: Path, destination: Path) -> None:
    """tar.gz of the data directory without the backups themselves (mode 0600)."""

    total = 0
    for path in _walk(data):
        with contextlib.suppress(FileNotFoundError):
            info = path.lstat()
            if not path.is_symlink() and path.is_file():
                total += info.st_size
    if total > MAX_BACKUP_BYTES:
        raise OSError(
            f"data volume holds {total} bytes, more than the {MAX_BACKUP_BYTES} backup limit"
        )
    destination.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(destination.parent, 0o700)
    os.chmod(destination.parent.parent, 0o700)
    for stale in destination.parent.glob("*.tmp"):
        stale.unlink(missing_ok=True)
    free = shutil.disk_usage(destination.parent).free
    if free < total + BACKUP_FREE_MARGIN:
        raise OSError(f"not enough free space for a backup ({free} bytes free, {total} needed)")
    temporary = destination.with_name(destination.name + ".tmp")
    try:
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(descriptor, "wb") as raw:
            with tarfile.open(fileobj=raw, mode="w:gz") as archive:
                for path in _walk(data):
                    with contextlib.suppress(FileNotFoundError):
                        archive.add(
                            path, arcname=path.relative_to(data).as_posix(), recursive=False
                        )
            raw.flush()
            os.fsync(raw.fileno())
        os.replace(temporary, destination)
    except BaseException:
        temporary.unlink(missing_ok=True)
        raise
    backups = sorted(destination.parent.glob("kamery-*.tar.gz"), key=lambda p: p.stat().st_mtime)
    for old in backups[:-BACKUP_KEEP]:
        old.unlink()


def restore_backup(data: Path, source: Path) -> None:
    """Put the data directory back as it was in the backup.

    The archive is unpacked next to the data first; only when that succeeded
    are the current entries moved aside and the restored ones moved in, so a
    broken archive never leaves a half-restored volume."""

    work = data / BACKUP_DIR / "przywracanie"
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True, mode=0o700)
    with tarfile.open(source, "r:gz") as archive:
        archive.extractall(work, filter="data")
    aside = data / BACKUP_DIR / f"odrzucone-{datetime.now().strftime('%Y%m%d-%H%M%S')}"
    aside.mkdir(parents=True, mode=0o700)
    for entry in list(_members(data)):
        os.replace(entry, aside / entry.name)
    for entry in sorted(work.iterdir()):
        os.replace(entry, data / entry.name)
    work.rmdir()
    rejected = sorted((data / BACKUP_DIR).glob("odrzucone-*"))
    for old in rejected[:-1]:
        shutil.rmtree(old, ignore_errors=True)


def check_health(state_dir: Path) -> int:
    try:
        age = time.time() - (state_dir / "heartbeat").stat().st_mtime
    except OSError:
        return 1
    return 0 if age < HEARTBEAT_MAX_AGE_S else 1


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    data = Path(os.environ.get("DATA_DIR", "/data"))
    if args[:1] == ["backup"] and len(args) == 2:
        make_backup(data, Path(args[1]))
        return 0
    if args[:1] == ["restore"] and len(args) == 2:
        restore_backup(data, Path(args[1]))
        return 0
    if args == ["health"]:
        return check_health(Path(os.environ.get("UPDATER_STATE_DIR", "/state")))
    if args:
        print("usage: python -m backend.app.updater [backup PATH | restore PATH | health]")
        return 2
    try:
        config = UpdaterConfig.from_env()
        updater = Updater(config, Docker(config.socket_path))
    except ValueError as exc:
        log(f"configuration error: {exc}")
        with contextlib.suppress(OSError):
            write_json(
                Path(os.environ.get("UPDATER_STATE_DIR", "/state")) / "status.json",
                {
                    "schema": 1,
                    "updated_at": now_iso(),
                    "phase": "error",
                    "message": f"Błąd ustawień aktualizatora: {exc}.",
                },
            )
        time.sleep(300)  # do not spin through the restart policy
        return 1
    log(
        f"started: {config.repo}, channel {config.channel}, "
        f"automatic install {'on' if config.auto_update else 'off'}, "
        f"window {config.window or 'any time'}"
    )
    updater.run_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
