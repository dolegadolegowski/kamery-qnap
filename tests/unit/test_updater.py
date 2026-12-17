from __future__ import annotations

import base64
import contextlib
import copy
import http.server
import io
import json
import os
import socketserver
import tarfile
import tempfile
import threading
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from backend.app import updater as up
from backend.app.updater import (
    BACKUP_DIR,
    OLD_SUFFIX,
    Docker,
    DockerError,
    ManifestError,
    NotFound,
    State,
    Updater,
    UpdaterConfig,
    Version,
    Window,
    create_body,
    demux_logs,
    extra_networks,
    fetch_manifest,
    key_id,
    load_keys,
    make_backup,
    restore_backup,
    verify_manifest,
)

REPO = "owner/kamery-qnap"
IMAGE = "ghcr.io/owner/kamery-qnap"
STABLE = f"{IMAGE}:stable"
SOURCE = "https://github.com/owner/kamery-qnap"
API = "https://api.example.test"
REV_OLD = "a" * 40
REV_NEW = "b" * 40
DIGEST_NEW = "sha256:" + "1" * 64
PROJECT = "kamery"


# ---------------------------------------------------------------------------- keys


@pytest.fixture
def signing(tmp_path: Path) -> tuple[Ed25519PrivateKey, Path]:
    private = Ed25519PrivateKey.generate()
    raw = private.public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw
    )
    keys = tmp_path / "keys"
    keys.mkdir()
    (keys / "release.pub").write_text("# test key\n" + base64.b64encode(raw).decode() + "\n")
    return private, keys


def sign(*privates: Ed25519PrivateKey, raw: bytes) -> bytes:
    entries = []
    for private in privates:
        pub = private.public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw
        )
        entries.append(
            {"key": key_id(pub), "signature": base64.b64encode(private.sign(raw)).decode()}
        )
    return json.dumps({"format": "kamery-ed25519-v2", "signatures": entries}).encode()


def manifest_bytes(version: str = "0.5.0", **extra: Any) -> bytes:
    data = {
        "schema": 1,
        "app": "kamery-qnap",
        "version": version,
        "image": IMAGE,
        "digest": DIGEST_NEW,
        "revision": REV_NEW,
        "min_version": None,
        "notes": "",
    }
    data.update(extra)
    return json.dumps(data).encode()


def make_config(tmp_path: Path, keys: Path, **env: str) -> UpdaterConfig:
    base = {
        "UPDATE_REPO": REPO,
        "UPDATE_API_BASE": API,
        "UPDATE_WINDOW": "03:00-05:00",
        "UPDATER_STATE_DIR": str(tmp_path / "state"),
        "UPDATER_KEYS_DIR": str(keys),
        "UPDATE_SOAK_S": "20",
        "UPDATE_HEALTH_TIMEOUT_S": "60",
    }
    base.update(env)
    return UpdaterConfig.from_env(base)


# ---------------------------------------------------------------------------- fake Docker


class FakeDocker(Docker):
    """In-memory Docker: enough of the Engine API semantics for the updater."""

    def __init__(self) -> None:
        super().__init__("/nonexistent.sock")
        self.images_by_id: dict[str, dict[str, Any]] = {}
        self.refs: dict[str, str] = {}
        self.registry: dict[str, dict[str, Any]] = {}
        self.containers_by_id: dict[str, dict[str, Any]] = {}
        self.calls: list[tuple[str, Any]] = []
        self.new_health: list[str | None] = ["starting", "healthy"]
        self.new_exits = False
        self.helper_codes: dict[str, int] = {}
        self.fail: dict[str, Exception] = {}
        self.fail_create: dict[str, DockerError] = {}  # by container name
        self.fail_inspect: dict[str, list[Exception]] = {}  # by container name, in order
        self.fail_remove: dict[str, Exception] = {}  # by container name
        self.on_start: list[Callable[[dict[str, Any]], None]] = []
        self.counter = 0

    # helpers for tests
    def add_image(self, ident: str, version: str, revision: str, **config: Any) -> dict[str, Any]:
        image = {
            "Id": ident,
            "Os": "linux",
            "Architecture": "amd64",
            "Config": {
                "Env": ["PATH=/usr/bin", f"APP_VERSION={version}"],
                "Cmd": ["python", "-m", "backend.app.qnap"],
                "User": "10001:10001",
                "Healthcheck": {"Test": ["CMD", "check", version]},
                "Volumes": {"/data": {}},
                "Labels": {
                    up.VERSION_LABEL: version,
                    up.REVISION_LABEL: revision,
                    up.SOURCE_LABEL: SOURCE,
                },
                **config,
            },
        }
        self.images_by_id[ident] = image
        return image

    def add_container(
        self, name: str, image_ref: str, labels: dict[str, str], **extra: Any
    ) -> dict[str, Any]:
        self.counter += 1
        ident = f"{self.counter:02d}" + "c" * 62
        image = self.images_by_id[self.resolve(image_ref)]
        config = self.merge(image, extra.pop("Config", {}))
        config["Image"] = image_ref
        config["Labels"] = {**image["Config"]["Labels"], **labels}
        container = {
            "Id": ident,
            "Name": "/" + name,
            "Image": image["Id"],
            "Config": config,
            "HostConfig": extra.pop("HostConfig", {"NetworkMode": "host", "Init": True}),
            "State": {
                "Running": True,
                "Status": "running",
                "Health": {"Status": "healthy"},
                "StartedAt": "2026-12-01T10:00:00Z",
            },
            "RestartCount": 0,
            "Mounts": extra.pop(
                "Mounts",
                [{"Type": "volume", "Name": "kamery_kamery-dane", "Destination": "/data"}],
            ),
            "NetworkSettings": extra.pop("NetworkSettings", {"Networks": {"host": {}}}),
        }
        self.containers_by_id[ident] = container
        return container

    @staticmethod
    def merge(image: dict[str, Any], body: dict[str, Any]) -> dict[str, Any]:
        defaults = image["Config"]
        config = copy.deepcopy(body)
        env = {e.split("=", 1)[0]: e for e in defaults.get("Env") or []}
        env.update({e.split("=", 1)[0]: e for e in body.get("Env") or []})
        config["Env"] = list(env.values())
        for key in ("Cmd", "User", "Healthcheck", "Volumes"):
            if not config.get(key):
                config[key] = copy.deepcopy(defaults.get(key))
        return config

    def resolve(self, ref: str) -> str:
        if ref in self.images_by_id:
            return ref
        if ref in self.refs:
            return self.refs[ref]
        raise DockerError(404, f"no such image: {ref}")

    def by_name(self, name: str) -> dict[str, Any] | None:
        for container in self.containers_by_id.values():
            if container["Name"] == "/" + name:
                return container
        return None

    def get(self, ident: str) -> dict[str, Any]:
        if ident in self.containers_by_id:
            return self.containers_by_id[ident]
        for container in self.containers_by_id.values():
            if container["Id"].startswith(ident) or container["Name"] == "/" + ident:
                return container
        raise DockerError(404, f"no such container: {ident}")

    def _maybe_fail(self, method: str) -> None:
        if method in self.fail:
            raise self.fail.pop(method)

    # API
    def containers(self, labels: dict[str, str], all_: bool = True) -> list[dict[str, Any]]:
        out = []
        for c in self.containers_by_id.values():
            if all(c["Config"]["Labels"].get(k) == v for k, v in labels.items()):
                out.append(
                    {
                        "Id": c["Id"],
                        "Names": [c["Name"]],
                        "State": "running" if c["State"]["Running"] else "exited",
                    }
                )
        return out

    def inspect_container(self, ident: str) -> dict[str, Any]:
        container = self.get(ident)
        queue = self.fail_inspect.get(container["Name"].lstrip("/"))
        if queue:
            raise queue.pop(0)
        if container.get("_health"):
            status = (
                container["_health"].pop(0)
                if len(container["_health"]) > 1
                else container["_health"][0]
            )
            container["State"]["Health"] = {"Status": status} if status else None
            if status is None:
                container["State"].pop("Health", None)
        if container.get("_exits"):
            container["State"]["Running"] = False
            container["State"]["ExitCode"] = 1
        return copy.deepcopy(container)

    def create(self, name: str, body: dict[str, Any]) -> str:
        self.calls.append(("create", name))
        self._maybe_fail("create")
        if name in self.fail_create:
            raise self.fail_create.pop(name)
        if self.by_name(name):
            raise DockerError(409, f"name {name} in use")
        image = self.images_by_id[self.resolve(body["Image"])]
        self.counter += 1
        ident = f"{self.counter:02d}" + "n" * 62
        config = {k: v for k, v in body.items() if k not in {"HostConfig", "NetworkingConfig"}}
        merged = self.merge(image, config)
        merged["Labels"] = {**image["Config"]["Labels"], **(body.get("Labels") or {})}
        container = {
            "Id": ident,
            "Name": "/" + name,
            "Image": image["Id"],
            "Config": merged,
            "HostConfig": body.get("HostConfig") or {},
            "State": {"Running": False, "Status": "created", "StartedAt": "0001-01-01T00:00:00Z"},
            "RestartCount": 0,
            "Mounts": [
                {
                    "Type": m["Type"],
                    "Name": m["Source"],
                    "Destination": m["Target"],
                }
                for m in (body.get("HostConfig") or {}).get("Mounts") or []
            ],
            "NetworkSettings": {"Networks": {}},
            "_body": copy.deepcopy(body),
        }
        self.containers_by_id[ident] = container
        return ident

    def start(self, ident: str) -> None:
        self.calls.append(("start", self.get(ident)["Name"].lstrip("/")))
        self._maybe_fail("start")
        container = self.get(ident)
        if container["State"]["Running"]:
            raise DockerError(304, "already started")
        container["State"]["Running"] = True
        container["State"]["StartedAt"] = "2026-12-18T03:31:00Z"
        labels = container["Config"]["Labels"]
        if labels.get(up.ROLE_LABEL) == up.ROLE_MAIN and container["Id"].startswith(
            tuple(f"{i:02d}n" for i in range(100))
        ):
            container["_health"] = list(self.new_health)
            container["_exits"] = self.new_exits
        for hook in self.on_start:
            hook(container)

    def stop(self, ident: str, timeout_s: int) -> None:
        self.calls.append(("stop", self.get(ident)["Name"].lstrip("/")))
        self._maybe_fail("stop")
        self.get(ident).pop("_stopping", None)  # a stop under way: this one waits for it
        self.get(ident)["State"]["Running"] = False

    def rename(self, ident: str, name: str) -> None:
        container = self.get(ident)
        self.calls.append(("rename", (container["Name"].lstrip("/"), name)))
        other = self.by_name(name)
        if other and other is not container:
            raise DockerError(409, "name in use")
        if other is container:
            raise DockerError(400, "same name")
        container["Name"] = "/" + name

    def remove(self, ident: str, force: bool = False) -> None:
        try:
            container = self.get(ident)
        except DockerError:
            return
        self.calls.append(("remove", container["Name"].lstrip("/")))
        if container["Name"].lstrip("/") in self.fail_remove:
            raise self.fail_remove.pop(container["Name"].lstrip("/"))
        del self.containers_by_id[container["Id"]]

    def update(self, ident: str, body: dict[str, Any]) -> None:
        self.calls.append(("update", (self.get(ident)["Name"].lstrip("/"), body)))
        self.get(ident)["HostConfig"]["RestartPolicy"] = body["RestartPolicy"]

    def connect(self, network: str, ident: str, endpoint: dict[str, Any]) -> None:
        self.calls.append(("connect", network))

    def wait(self, ident: str, timeout_s: float) -> int:
        container = self.get(ident)
        command = container["Config"]["Cmd"]
        self.calls.append(("helper", command[3:]))
        container["State"]["Running"] = False
        return self.helper_codes.get(command[3], 0)

    def logs(self, ident: str, tail: int = 40) -> str:
        return "log line\n"

    def inspect_image(self, ref: str) -> dict[str, Any]:
        return copy.deepcopy(self.images_by_id[self.resolve(ref)])

    def images(self, reference: str) -> list[dict[str, Any]]:
        return [
            {"Id": i}
            for i in self.images_by_id
            if any(r.startswith(reference) and v == i for r, v in self.refs.items())
        ]

    def pull(self, image: str, digest: str, timeout_s: float = 1800) -> None:
        self.calls.append(("pull", f"{image}@{digest}"))
        self._maybe_fail("pull")
        if digest not in self.registry:
            raise DockerError(404, "manifest unknown")
        pulled = copy.deepcopy(self.registry[digest])
        self.images_by_id[pulled["Id"]] = pulled
        self.refs[f"{image}@{digest}"] = pulled["Id"]

    def tag(self, ref: str, repo: str, tag: str) -> None:
        self.calls.append(("tag", (self.resolve(ref), f"{repo}:{tag}")))
        self.refs[f"{repo}:{tag}"] = self.resolve(ref)

    def remove_image(self, ref: str) -> None:
        self.calls.append(("remove_image", ref))
        ident = self.resolve(ref)
        if any(c["Image"] == ident for c in self.containers_by_id.values()):
            raise DockerError(409, "image in use")
        del self.images_by_id[ident]
        self.refs = {r: v for r, v in self.refs.items() if v != ident}

    def info(self) -> dict[str, Any]:
        return {"Architecture": "x86_64"}


class Clock:
    def __init__(self) -> None:
        self.t = 1000.0

    def __call__(self) -> float:
        return self.t

    def sleep(self, seconds: float) -> None:
        self.t += seconds


@pytest.fixture
def world(tmp_path: Path, signing: tuple[Ed25519PrivateKey, Path]) -> dict[str, Any]:
    private, keys = signing
    docker = FakeDocker()
    docker.add_image("sha256:old", "0.4.0", REV_OLD)
    docker.refs[STABLE] = "sha256:old"
    docker.refs[f"{IMAGE}:0.4.0"] = "sha256:old"
    docker.add_image("sha256:older", "0.3.9", "c" * 40)
    docker.refs[f"{IMAGE}:0.3.9"] = "sha256:older"
    new = docker.add_image("sha256:new", "0.5.0", REV_NEW)
    docker.registry[DIGEST_NEW] = copy.deepcopy(new)
    del docker.images_by_id["sha256:new"]
    main = docker.add_container(
        "kamery",
        STABLE,
        {
            up.ROLE_LABEL: up.ROLE_MAIN,
            up.PROJECT_LABEL: PROJECT,
            up.COMPOSE_IMAGE_LABEL: "sha256:old",
        },
        Config={"Env": ["TZ=Europe/Warsaw"], "StopTimeout": 25, "Hostname": "NAS"},
    )
    me = docker.add_container(
        "kamery-aktualizator",
        STABLE,
        {up.ROLE_LABEL: up.ROLE_UPDATER, up.PROJECT_LABEL: PROJECT},
        Config={"Cmd": ["python", "-m", "backend.app.updater"], "User": "0:0"},
        HostConfig={"NetworkMode": "kamery_default", "RestartPolicy": {"Name": "unless-stopped"}},
        NetworkSettings={
            "Networks": {"kamery_default": {"Aliases": ["aktualizator", "kamery-aktualizator"]}}
        },
        Mounts=[{"Type": "volume", "Name": "kamery_kamery-aktualizacje", "Destination": "/state"}],
    )
    raw = manifest_bytes()
    releases = {
        f"{API}/repos/{REPO}/releases/latest": json.dumps(
            {
                "tag_name": "v0.5.0",
                "draft": False,
                "assets": [
                    {"name": "release.json", "browser_download_url": "https://dl/release.json"},
                    {
                        "name": "release.json.sig",
                        "browser_download_url": "https://dl/release.json.sig",
                    },
                ],
            }
        ).encode(),
        "https://dl/release.json": raw,
        "https://dl/release.json.sig": sign(private, raw=raw),
        f"{API}/repos/{REPO}": b'{"private": false}',  # public
    }

    def fetch(url: str, max_bytes: int) -> bytes:
        if url not in releases:
            raise NotFound(url)
        return releases[url]

    clock = Clock()
    moment = {"now": datetime(2026, 12, 18, 3, 30).astimezone()}
    config = make_config(tmp_path, keys)

    def report_ready(container: dict[str, Any]) -> None:
        if container["Config"]["Labels"].get(up.ROLE_LABEL) == up.ROLE_UPDATER:
            up.write_json(config.state_dir / "ready.json", {"container": container["Id"]})

    docker.on_start.append(report_ready)

    def build(**env: str) -> Updater:
        cfg = make_config(tmp_path, keys, **env) if env else config
        u = Updater(
            cfg,
            docker,
            fetch=fetch,
            clock=clock,
            sleep=clock.sleep,
            now=lambda: moment["now"],
            self_id=me["Id"][:12],
        )
        u.project = PROJECT
        return u

    return {
        "docker": docker,
        "main": main,
        "me": me,
        "releases": releases,
        "private": private,
        "build": build,
        "clock": clock,
        "moment": moment,
        "tmp": tmp_path,
        "keys": keys,
    }


def status(world: dict[str, Any]) -> dict[str, Any]:
    return json.loads((world["tmp"] / "state" / "status.json").read_text())


# ---------------------------------------------------------------------------- settings


def test_window_parsing_and_overnight_spans() -> None:
    window = Window.parse("03:00-05:00")
    assert window is not None and str(window) == "03:00–05:00"
    assert window.contains(datetime(2026, 1, 1, 3, 0))
    assert window.contains(datetime(2026, 1, 1, 4, 59))
    assert not window.contains(datetime(2026, 1, 1, 5, 0))
    night = Window.parse("23:30 – 01:00")
    assert night is not None
    assert night.contains(datetime(2026, 1, 1, 23, 45)) and night.contains(
        datetime(2026, 1, 1, 0, 30)
    )
    assert not night.contains(datetime(2026, 1, 1, 12, 0))
    assert Window.parse("zawsze") is None and Window.parse("") is None
    for bad in ("3-5", "25:00-01:00", "04:00-04:00"):
        with pytest.raises(ValueError):
            Window.parse(bad)


def test_config_defaults_and_validation(tmp_path: Path) -> None:
    config = UpdaterConfig.from_env({"UPDATE_REPO": "Owner/Kamery-QNAP"})
    assert config.image == "ghcr.io/owner/kamery-qnap"
    assert config.stable_ref == "ghcr.io/owner/kamery-qnap:stable"
    assert config.source_url == "https://github.com/Owner/Kamery-QNAP"
    assert config.auto_update and config.channel == "stable"
    assert config.check_interval_s == 6 * 3600 and config.api_base == "https://api.github.com"
    for env in (
        {},
        {"UPDATE_REPO": "no-slash"},
        {"UPDATE_REPO": REPO, "AUTO_UPDATE": "maybe"},
        {"UPDATE_REPO": REPO, "UPDATE_CHECK_HOURS": "0.1"},
        {"UPDATE_REPO": REPO, "UPDATE_CHANNEL": "nightly"},
        {"UPDATE_REPO": REPO, "UPDATE_API_BASE": "file:///etc"},
        {"UPDATE_REPO": REPO, "UPDATE_IMAGE": "Ghcr.io/x:tag"},
    ):
        with pytest.raises(ValueError):
            UpdaterConfig.from_env(env)
    assert not UpdaterConfig.from_env({"UPDATE_REPO": REPO, "AUTO_UPDATE": "nie"}).auto_update


def test_versions_compare_numerically() -> None:
    assert Version.parse("0.10.0") > Version.parse("0.9.9")
    assert str(Version.parse("1.2.3")) == "1.2.3"
    for bad in ("v1.2.3", "1.2", "01.2.3", "1.2.3-rc1", None):
        assert Version.maybe(bad) is None


# ---------------------------------------------------------------------------- signatures


def test_signed_manifest_is_accepted(
    tmp_path: Path, signing: tuple[Ed25519PrivateKey, Path]
) -> None:
    private, keys = signing
    config = make_config(tmp_path, keys)
    raw = manifest_bytes(min_version="0.4.0")
    manifest = verify_manifest(raw, sign(private, raw=raw), load_keys(keys), config)
    assert str(manifest.version) == "0.5.0" and manifest.digest == DIGEST_NEW
    assert str(manifest.min_version) == "0.4.0"


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"app": "other"}, "another application"),
        ({"schema": 2}, "another application"),
        ({"image": "ghcr.io/evil/image"}, "is for image"),
        ({"digest": "sha256:short"}, "malformed digest"),
        ({"revision": "main"}, "malformed digest"),
        ({"min_version": "latest"}, "malformed min_version"),
        ({"version": "0.5"}, "incomplete"),
    ],
)
def test_manifest_content_is_checked_after_the_signature(
    tmp_path: Path, signing: tuple[Ed25519PrivateKey, Path], change: dict[str, Any], message: str
) -> None:
    private, keys = signing
    raw = manifest_bytes(**change)
    with pytest.raises(ManifestError, match=message):
        verify_manifest(raw, sign(private, raw=raw), load_keys(keys), make_config(tmp_path, keys))


def test_tampered_or_foreign_signatures_are_rejected(
    tmp_path: Path, signing: tuple[Ed25519PrivateKey, Path]
) -> None:
    private, keys = signing
    config = make_config(tmp_path, keys)
    loaded = load_keys(keys)
    raw = manifest_bytes()
    good = sign(private, raw=raw)
    with pytest.raises(ManifestError, match="invalid signature"):
        verify_manifest(raw.replace(b"0.5.0", b"9.5.0"), good, loaded, config)
    with pytest.raises(ManifestError, match="unknown key"):
        verify_manifest(raw, sign(Ed25519PrivateKey.generate(), raw=raw), loaded, config)
    with pytest.raises(ManifestError, match="unreadable"):
        verify_manifest(raw, b"not json", loaded, config)
    with pytest.raises(ManifestError, match="no release keys"):
        verify_manifest(raw, good, {}, config)
    # hostile files are clean rejections, never an exception that ends the updater
    with pytest.raises(ManifestError, match="unreadable"):
        verify_manifest(raw, b"[" * 4000, loaded, config)
    with pytest.raises(ManifestError, match="too large"):
        verify_manifest(raw, b" " * 5000, loaded, config)
    nested = b'{"a":' * 50000 + b"1" + b"}" * 50000
    with pytest.raises(ManifestError, match="not JSON"):
        verify_manifest(nested, sign(private, raw=nested), loaded, config)
    with pytest.raises(ManifestError, match="unreadable"):
        verify_manifest(raw, json.dumps({"format": "kamery-ed25519-v2"}).encode(), loaded, config)
    too_many = json.loads(sign(*[private] * 5, raw=raw))
    with pytest.raises(ManifestError, match="unreadable"):
        verify_manifest(raw, json.dumps(too_many).encode(), loaded, config)
    v1 = json.loads(good)["signatures"][0] | {"format": "kamery-ed25519-v1"}
    with pytest.raises(ManifestError, match="unreadable"):
        verify_manifest(raw, json.dumps(v1).encode(), loaded, config)


def test_key_rotation_signatures(tmp_path: Path, signing: tuple[Ed25519PrivateKey, Path]) -> None:
    """A release signed with the old and the new key: updaters knowing either accept it;
    a broken signature by a known key is never outvoted by a good one."""

    old, keys = signing
    new = Ed25519PrivateKey.generate()
    config = make_config(tmp_path, keys)
    raw = manifest_bytes()
    both = sign(old, new, raw=raw)
    assert verify_manifest(raw, both, load_keys(keys), config).digest == DIGEST_NEW
    new_only = tmp_path / "new-keys"
    new_only.mkdir()
    pub = new.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    (new_only / "new.pub").write_text(base64.b64encode(pub).decode() + "\n")
    assert verify_manifest(raw, both, load_keys(new_only), config).digest == DIGEST_NEW
    envelope = json.loads(both)
    envelope["signatures"][1]["signature"] = base64.b64encode(new.sign(b"other")).decode()
    with pytest.raises(ManifestError, match="invalid signature"):
        verify_manifest(raw, json.dumps(envelope).encode(), load_keys(new_only), config)


def test_key_files_must_hold_one_ed25519_key(tmp_path: Path) -> None:
    (tmp_path / "a.pub").write_text(base64.b64encode(b"x" * 31).decode())
    with pytest.raises(ValueError):
        load_keys(tmp_path)
    assert load_keys(tmp_path / "missing") == {}


def test_release_lookup(world: dict[str, Any]) -> None:
    updater = world["build"]()
    signed = fetch_manifest(updater.config, updater.fetch, updater.keys)
    assert signed is not None and str(signed.manifest.version) == "0.5.0"
    releases = world["releases"]
    latest = f"{API}/repos/{REPO}/releases/latest"
    original = releases[latest]
    releases[latest] = original.replace(b'"v0.5.0"', b'"v0.6.0"')
    with pytest.raises(ManifestError, match="carries the manifest"):
        fetch_manifest(updater.config, updater.fetch, updater.keys)
    releases[latest] = json.dumps({"tag_name": "v0.6.0", "assets": []}).encode()
    with pytest.raises(ManifestError, match="no signed"):
        fetch_manifest(updater.config, updater.fetch, updater.keys)
    del releases[latest]
    assert fetch_manifest(updater.config, updater.fetch, updater.keys) is None


def test_a_private_or_missing_repository_is_reported_not_taken_for_up_to_date(
    world: dict[str, Any],
) -> None:
    releases = world["releases"]
    del releases[f"{API}/repos/{REPO}/releases/latest"]
    public = releases.pop(f"{API}/repos/{REPO}")
    updater = world["build"]()
    updater.check()  # the repository itself does not answer either: private or missing
    assert status(world)["phase"] == "error"
    assert "nie istnieje albo nie jest publiczne" in status(world)["message"]
    releases[f"{API}/repos/{REPO}"] = public
    updater.check()  # public, just no release yet
    assert status(world)["phase"] == "up-to-date"


def test_test_channel_takes_the_highest_release_including_prereleases(
    world: dict[str, Any],
) -> None:
    releases = world["releases"]
    listing = [
        {"tag_name": "v0.4.5", "draft": False, "prerelease": False, "assets": []},
        {"tag_name": "v0.9.0", "draft": True, "assets": []},
        json.loads(releases[f"{API}/repos/{REPO}/releases/latest"]) | {"prerelease": True},
    ]
    releases[f"{API}/repos/{REPO}/releases?per_page=30"] = json.dumps(listing).encode()
    updater = world["build"](UPDATE_CHANNEL="test")
    signed = fetch_manifest(updater.config, updater.fetch, updater.keys)
    assert signed is not None and str(signed.manifest.version) == "0.5.0"


# ---------------------------------------------------------------------------- decisions


def test_check_schedules_a_newer_signed_release(world: dict[str, Any]) -> None:
    updater = world["build"]()
    updater.check()
    assert updater.state.pending and updater.state.pending["version"] == "0.5.0"
    report = status(world)
    assert report["phase"] == "scheduled" and report["current"] == "0.4.0"
    assert report["latest"] == "0.5.0" and "03:00–05:00" in report["message"]


def test_check_when_up_to_date_or_rejected(world: dict[str, Any]) -> None:
    docker = world["docker"]
    docker.refs[STABLE] = "sha256:new0"
    docker.add_image("sha256:new0", "0.5.0", REV_NEW)
    world["main"]["Image"] = "sha256:new0"
    updater = world["build"]()
    updater.check()
    assert updater.state.pending is None and status(world)["phase"] == "up-to-date"

    world["main"]["Image"] = "sha256:old"
    world["releases"]["https://dl/release.json.sig"] = sign(Ed25519PrivateKey.generate(), raw=b"x")
    updater.check()
    assert updater.state.pending is None
    assert status(world)["phase"] == "error" and "odrzucone" in status(world)["message"]


def test_decisions_for_disabled_bad_and_too_old(world: dict[str, Any]) -> None:
    updater = world["build"](AUTO_UPDATE="false")
    updater.check()
    assert status(world)["phase"] == "available" and not updater.install_due()

    updater = world["build"]()
    updater.state.bad_versions.append("0.5.0")
    updater.check()
    assert updater.state.pending is None and status(world)["phase"] == "rolled-back"

    raw = manifest_bytes(min_version="0.4.5")
    world["releases"]["https://dl/release.json"] = raw
    world["releases"]["https://dl/release.json.sig"] = sign(world["private"], raw=raw)
    updater = world["build"]()
    updater.state.bad_versions.clear()
    updater.check()
    assert updater.state.pending is None and status(world)["phase"] == "manual"


def test_install_waits_for_the_window(world: dict[str, Any]) -> None:
    updater = world["build"]()
    updater.check()
    world["moment"]["now"] = datetime(2026, 12, 18, 12, 0).astimezone()
    assert not updater.install_due()
    world["moment"]["now"] = datetime(2026, 12, 18, 4, 0).astimezone()
    assert updater.install_due()
    always = world["build"](UPDATE_WINDOW="zawsze")
    always.check()
    world["moment"]["now"] = datetime(2026, 12, 18, 12, 0).astimezone()
    assert always.install_due()


# ---------------------------------------------------------------------------- install


def test_successful_update_recreates_the_container_and_keeps_its_settings(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    updater.check()
    assert updater.install()

    names = [
        c
        for c in docker.calls
        if c[0] in {"pull", "helper", "stop", "rename", "create", "start", "remove"}
        and "pomocnik" not in str(c[1])
    ]
    assert names[0] == ("pull", f"{IMAGE}@{DIGEST_NEW}")
    assert names[1][0] == "helper" and names[1][1][0] == "backup"
    assert names[2:6] == [
        ("stop", "kamery"),
        ("rename", ("kamery", "kamery" + OLD_SUFFIX)),
        ("create", "kamery"),
        ("start", "kamery"),
    ]
    assert ("remove", "kamery" + OLD_SUFFIX) in docker.calls
    new = docker.by_name("kamery")
    assert new is not None and new["Image"] == "sha256:new"
    body = new["_body"]
    assert body["Image"] == STABLE
    assert "TZ=Europe/Warsaw" in body["Env"] and "PATH=/usr/bin" not in body["Env"]
    assert "APP_VERSION=0.4.0" not in body["Env"]
    assert new["Config"]["Healthcheck"] == {"Test": ["CMD", "check", "0.5.0"]}
    assert "Hostname" not in body and body["StopTimeout"] == 25
    assert body["Labels"][up.COMPOSE_IMAGE_LABEL] == "sha256:new"
    assert body["Labels"][up.ROLE_LABEL] == up.ROLE_MAIN
    assert up.VERSION_LABEL not in body["Labels"]
    assert new["Config"]["Labels"][up.VERSION_LABEL] == "0.5.0"
    assert body["HostConfig"] == {"NetworkMode": "host", "Init": True}
    assert docker.refs[STABLE] == "sha256:new" and docker.refs[f"{IMAGE}:0.5.0"] == "sha256:new"
    # the previous version stays for a manual rollback, older ones go
    assert "sha256:old" in docker.images_by_id and "sha256:older" not in docker.images_by_id
    helper = [c for c in docker.calls if c[0] == "create" and "pomocnik" in c[1]]
    assert helper
    assert status(world)["phase"] == "updated" and status(world)["current"] == "0.5.0"
    state = State.load(world["tmp"] / "state" / "state.json")
    assert (
        state.operation is None
        and state.pending is None
        and state.history[-1]["event"] == "updated"
    )


def test_helper_runs_as_the_app_user_without_network(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    captured: list[dict[str, Any]] = []
    original = docker.create

    def spy(name: str, body: dict[str, Any]) -> str:
        if "pomocnik" in name:
            captured.append(copy.deepcopy(body))
        return original(name, body)

    docker.create = spy  # type: ignore[method-assign]
    updater = world["build"]()
    updater.check()
    assert updater.install()
    body = captured[0]
    assert body["Image"] == "sha256:old" and body["User"] == "10001:10001"
    assert body["HostConfig"]["NetworkMode"] == "none" and body["HostConfig"]["ReadonlyRootfs"]
    assert body["HostConfig"]["CapDrop"] == ["ALL"]
    assert body["HostConfig"]["Mounts"] == [
        {"Type": "volume", "Source": "kamery_kamery-dane", "Target": "/data"}
    ]
    assert body["Cmd"][:4] == ["python", "-m", "backend.app.updater", "backup"]
    assert body["Cmd"][4].startswith(f"/data/{BACKUP_DIR}/kopie/kamery-0.4.0-")


def test_unhealthy_release_is_rolled_back_with_the_data(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    docker.new_health = ["starting", "unhealthy"]
    updater = world["build"]()
    updater.check()
    assert not updater.install()
    old = docker.by_name("kamery")
    assert old is not None and old["Image"] == "sha256:old" and old["State"]["Running"]
    assert docker.by_name("kamery" + OLD_SUFFIX) is None
    assert len([c for c in docker.containers_by_id.values() if c["Name"] == "/kamery"]) == 1
    assert docker.refs[STABLE] == "sha256:old"
    helpers = [c[1][0] for c in docker.calls if c[0] == "helper"]
    assert helpers == ["backup", "restore"]
    assert updater.state.bad_versions == ["0.5.0"] and updater.state.pending is None
    assert (
        status(world)["phase"] == "rolled-back" and "dane przywrócone" in status(world)["message"]
    )
    updater.check()
    assert updater.state.pending is None


def test_release_that_exits_or_never_gets_healthy_is_rolled_back(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    docker.new_exits = True
    updater = world["build"]()
    updater.check()
    assert not updater.install()
    assert "stopped" in status(world)["message"]

    docker.new_exits = False
    docker.new_health = ["starting"]
    updater = world["build"]()
    updater.state.bad_versions.clear()
    updater.check()
    assert not updater.install()
    assert "not healthy after 60 s" in status(world)["message"]
    assert docker.by_name("kamery")["Image"] == "sha256:old"  # type: ignore[index]


def test_image_that_does_not_match_the_signed_release_is_never_started(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    docker.registry[DIGEST_NEW]["Config"]["Labels"][up.REVISION_LABEL] = "d" * 40
    updater = world["build"]()
    updater.check()
    assert not updater.install()
    assert not [c for c in docker.calls if c[0] in {"stop", "rename"}]
    assert updater.state.bad_versions == ["0.5.0"]
    assert "does not match" in status(world)["message"]


def test_stopped_or_foreign_main_container_is_left_alone(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    world["main"]["State"]["Running"] = False
    updater = world["build"]()
    updater.check()
    assert not updater.install()
    assert "stopped" in status(world)["message"]
    world["main"]["State"]["Running"] = True
    world["main"]["Config"]["Image"] = "imou-camera-viewer-qnap:0.4.0"
    updater.state.retry_after = None
    assert not updater.install()
    assert "YAML" in status(world)["message"]
    assert not [c for c in docker.calls if c[0] in {"pull", "stop"}]
    assert updater.state.retry_after and not updater.install_due()
    world["moment"]["now"] += timedelta(minutes=61)
    assert updater.install_due()


def test_failure_before_the_new_version_runs_is_retried_then_given_up(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    updater.check()
    for attempt in range(1, 4):
        docker.fail_create["kamery"] = DockerError(500, "create failed")
        updater.state.retry_after = None
        assert not updater.install()
        old = docker.by_name("kamery")
        assert old is not None and old["Image"] == "sha256:old" and old["State"]["Running"]
        assert docker.refs[STABLE] == "sha256:old"
        assert updater.state.attempts.get("0.5.0", 0) == (attempt if attempt < 3 else 3)
        assert [c[1][0] for c in docker.calls if c[0] == "helper"].count("restore") == 0
    assert updater.state.bad_versions == ["0.5.0"] and updater.state.pending is None
    updater.check()
    assert status(world)["phase"] == "rolled-back"
    assert "nie dało się jej uruchomić" in status(world)["message"]


def test_network_or_disk_failures_are_retried_without_giving_up(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    updater.check()
    for _ in range(6):
        docker.fail["pull"] = DockerError(500, "registry unavailable")
        updater.state.retry_after = None
        assert not updater.install()
        docker.helper_codes["backup"] = 1
        updater.state.retry_after = None
        assert not updater.install()
        docker.helper_codes.pop("backup")
    assert updater.state.bad_versions == [] and updater.state.attempts == {}
    assert updater.state.pending and "Ponowna próba po" in status(world)["message"]
    assert not [c for c in docker.calls if c[0] in {"stop", "rename"}]
    updater.state.retry_after = None
    assert updater.install()


def test_pending_release_is_verified_again_before_install(world: dict[str, Any]) -> None:
    updater = world["build"]()
    updater.check()
    assert updater.state.pending
    pending = dict(updater.state.pending)
    pending["manifest"] = base64.b64encode(manifest_bytes(digest="sha256:" + "2" * 64)).decode()
    updater.state.pending = pending
    assert not updater.install()
    assert updater.state.pending is None and "odrzucone" in status(world)["message"]
    assert not [c for c in world["docker"].calls if c[0] == "pull"]


# ---------------------------------------------------------------------------- recovery


def test_restart_after_the_new_version_started_finishes_the_update(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    updater.check()
    original = updater.wait_healthy
    updater.wait_healthy = lambda ident: (_ for _ in ()).throw(KeyboardInterrupt())  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        updater.install()
    assert State.load(world["tmp"] / "state" / "state.json").operation["step"] == "started"  # type: ignore[index]
    del original
    fresh = world["build"]()
    fresh.recover()
    assert docker.by_name("kamery")["Image"] == "sha256:new"  # type: ignore[index]
    assert docker.by_name("kamery" + OLD_SUFFIX) is None
    assert fresh.state.operation is None and status(world)["phase"] == "updated"


def test_restart_in_the_middle_rolls_back(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    updater.check()

    def crash(operation: dict[str, Any], main: dict[str, Any], old: dict[str, Any]) -> None:
        updater.docker.stop(operation["old_id"], 25)
        operation["step"] = "stopped"
        updater.save()
        updater.docker.rename(operation["old_id"], "kamery" + OLD_SUFFIX)
        operation["step"] = "renamed"
        updater.save()
        raise KeyboardInterrupt

    updater.swap = crash  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        updater.install()
    assert docker.by_name("kamery") is None
    fresh = world["build"]()
    fresh.recover()
    old = docker.by_name("kamery")
    assert old is not None and old["Image"] == "sha256:old" and old["State"]["Running"]
    # an interruption is not the release's fault: retried later, not counted
    assert fresh.state.operation is None and fresh.state.attempts == {}
    assert fresh.state.retry_after and fresh.state.pending


def test_restart_while_stopping_starts_the_old_container_again(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    updater.check()

    def crash(operation: dict[str, Any], main: dict[str, Any], old: dict[str, Any]) -> None:
        updater.docker.stop(operation["old_id"], 25)  # the daemon finishes the stop
        raise KeyboardInterrupt

    updater.swap = crash  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        updater.install()
    assert State.load(world["tmp"] / "state" / "state.json").operation["step"] == "prepared"  # type: ignore[index]
    assert not docker.by_name("kamery")["State"]["Running"]  # type: ignore[index]
    fresh = world["build"]()
    fresh.recover()
    old = docker.by_name("kamery")
    assert old is not None and old["Image"] == "sha256:old" and old["State"]["Running"]
    assert fresh.state.operation is None and not fresh.state.bad_versions


def test_restart_right_after_create_removes_the_unrecorded_container(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    updater.check()
    original_create = docker.create

    def create_then_crash(name: str, body: dict[str, Any]) -> str:
        ident = original_create(name, body)
        if name == "kamery":
            raise KeyboardInterrupt  # killed before the id was saved
        return ident

    docker.create = create_then_crash  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        updater.install()
    docker.create = original_create  # type: ignore[method-assign]
    operation = State.load(world["tmp"] / "state" / "state.json").operation
    assert operation and operation["step"] == "creating" and operation["new_id"] is None
    assert docker.by_name("kamery")["Image"] == "sha256:new"  # type: ignore[index]
    fresh = world["build"]()
    fresh.recover()
    live = docker.by_name("kamery")
    assert live is not None and live["Image"] == "sha256:old" and live["State"]["Running"]
    assert docker.by_name("kamery" + OLD_SUFFIX) is None
    assert docker.refs[STABLE] == "sha256:old"
    assert [c[1][0] for c in docker.calls if c[0] == "helper"].count("restore") == 0


def test_restart_after_the_new_container_ran_restores_the_data(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    updater.check()
    original_start = docker.start

    def start_then_crash(ident: str) -> None:
        original_start(ident)
        if docker.get(ident)["Name"] == "/kamery":
            docker.get(ident)["State"]["Running"] = False  # it ran, then the NAS lost power
            raise KeyboardInterrupt

    docker.start = start_then_crash  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        updater.install()
    docker.start = original_start  # type: ignore[method-assign]
    assert State.load(world["tmp"] / "state" / "state.json").operation["step"] == "starting"  # type: ignore[index]
    fresh = world["build"]()
    fresh.recover()
    live = docker.by_name("kamery")
    assert live is not None and live["Image"] == "sha256:old" and live["State"]["Running"]
    assert [c[1][0] for c in docker.calls if c[0] == "helper"].count("restore") == 1


def test_an_unexpected_error_leaves_the_update_to_recovery(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    clock: Clock = world["clock"]
    updater = world["build"]()
    assert not updater.start()
    original = updater.wait_healthy
    seen = {"broken": 0, "checked": 0, "sleeps": 0}

    def broken_once(ident: str) -> tuple[bool, str]:
        if not seen["broken"]:
            seen["broken"] += 1
            raise KeyError("boom")
        return original(ident)

    def sleep(seconds: float) -> None:
        seen["sleeps"] += 1
        if seen["broken"] and not seen["checked"]:
            seen["checked"] = 1
            # right after the error nothing was undone: recover() decides later
            assert status(world)["phase"] == "error" and updater.state.operation is not None
            assert docker.by_name("kamery")["Image"] == "sha256:new"  # type: ignore[index]
        if seen["sleeps"] > 500 or (seen["checked"] and updater.state.operation is None):
            raise SystemExit  # end the test loop
        clock.sleep(seconds)

    updater.wait_healthy = broken_once  # type: ignore[method-assign]
    updater.sleep = sleep  # type: ignore[method-assign]
    with contextlib.suppress(SystemExit):
        updater.run_forever()
    live = docker.by_name("kamery")
    assert live is not None and live["Image"] == "sha256:new" and live["State"]["Running"]
    assert updater.state.operation is None and updater.state.verified_image == "sha256:new"
    assert _restores(docker) == 0 and seen["checked"]


def test_a_start_up_error_after_a_deferred_recovery_does_not_undo_a_good_update(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    clock: Clock = world["clock"]
    updater = world["build"]()
    updater.check()
    updater.wait_healthy = lambda ident: (_ for _ in ()).throw(KeyboardInterrupt())  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        updater.install()  # power cut during the trial period
    docker.fail_inspect["kamery"] = [TimeoutError("timed out")] * 3
    original_containers = docker.containers

    def silent(labels: dict[str, str], all_: bool = True) -> list[dict[str, Any]]:
        raise TimeoutError("timed out")

    docker.containers = silent  # type: ignore[method-assign]
    fresh = world["build"]()
    seen = {"raised": 0, "checked": 0, "sleeps": 0}

    def unexpected() -> bool:
        seen["raised"] += 1
        raise KeyError("boom")

    def sleep(seconds: float) -> None:
        seen["sleeps"] += 1
        if seen["raised"] and not seen["checked"]:
            seen["checked"] = 1
            assert fresh.state.operation is not None and _restores(docker) == 0
            assert docker.by_name("kamery")["Image"] == "sha256:new"  # type: ignore[index]
            del fresh.self_update  # back to the real one
            docker.containers = original_containers  # type: ignore[method-assign]
        if seen["sleeps"] > 500 or (seen["checked"] and fresh.state.operation is None):
            raise SystemExit
        clock.sleep(seconds)

    fresh.self_update = unexpected  # type: ignore[method-assign]
    fresh.sleep = sleep  # type: ignore[method-assign]
    with contextlib.suppress(SystemExit):
        fresh.run_forever()
    assert seen["checked"] and fresh.state.operation is None
    assert docker.by_name("kamery")["Image"] == "sha256:new"  # type: ignore[index]
    assert _restores(docker) == 0 and fresh.state.verified_image == "sha256:new"


def test_docker_not_answering_during_clean_up_does_not_break_start_up(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]

    def silent(labels: dict[str, str], all_: bool = True) -> list[dict[str, Any]]:
        raise TimeoutError("timed out")

    updater = world["build"]()
    updater.check()
    assert updater.install()
    docker.containers = silent  # type: ignore[method-assign]
    docker.fail_inspect["kamery-aktualizator"] = [TimeoutError("timed out")] * 2
    restarted = world["build"]()
    restarted.settled = True
    restarted.cleanup_old_updaters(docker.by_name("kamery-aktualizator"))  # no raise
    assert not restarted.self_update()  # postponed, no raise


def test_a_failed_clean_up_after_a_good_update_keeps_the_new_version(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    docker.fail_remove["kamery" + OLD_SUFFIX] = DockerError(500, "device or resource busy")
    updater = world["build"]()
    updater.check()
    assert updater.install()
    live = docker.by_name("kamery")
    assert live is not None and live["Image"] == "sha256:new" and live["State"]["Running"]
    assert updater.state.operation is None and updater.state.verified_image == "sha256:new"
    assert status(world)["phase"] == "updated"
    leftover = docker.by_name("kamery" + OLD_SUFFIX)
    assert leftover is not None and not leftover["State"]["Running"]
    world["build"]().start()  # the next start removes what was left
    assert docker.by_name("kamery" + OLD_SUFFIX) is None
    assert docker.by_name("kamery")["Image"] == "sha256:new"  # type: ignore[index]


def test_rollback_waits_for_a_stop_that_is_still_under_way(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    updater.check()

    def die_during_the_stop(operation: dict[str, Any], main: dict[str, Any], old: Any) -> None:
        docker.get(operation["old_id"])["_stopping"] = True  # the daemon is still stopping it
        raise KeyboardInterrupt

    updater.swap = die_during_the_stop  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        updater.install()
    fresh = world["build"]()
    fresh.recover()
    # the daemon finishes any stop that is still pending
    for container in docker.containers_by_id.values():
        if container.pop("_stopping", None):
            container["State"]["Running"] = False
    live = docker.by_name("kamery")
    assert live is not None and live["Image"] == "sha256:old" and live["State"]["Running"]
    assert fresh.state.operation is None and not fresh.state.bad_versions


def test_socket_errors_do_not_stop_a_rollback(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    docker.new_health = ["unhealthy"]
    updater = world["build"]()
    updater.check()
    original_stop = docker.stop

    def slow_stop(ident: str, timeout_s: int) -> None:
        if docker.get(ident)["Image"] == "sha256:new":
            raise TimeoutError("timed out")  # the busy NAS does not answer in time
        original_stop(ident, timeout_s)

    docker.stop = slow_stop  # type: ignore[method-assign]
    assert not updater.install()
    live = docker.by_name("kamery")
    assert live is not None and live["Image"] == "sha256:old" and live["State"]["Running"]
    assert updater.state.operation is None and updater.state.bad_versions == ["0.5.0"]


def test_an_interrupted_rollback_is_redone_with_its_reason(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    docker.new_health = ["unhealthy"]
    updater = world["build"]()
    updater.check()
    original_helper = updater.run_helper

    def die_during_restore(image_id: str, mount: Any, user: str, args: list[str]) -> None:
        if args[0] == "restore":
            raise KeyboardInterrupt
        original_helper(image_id, mount, user, args)

    updater.run_helper = die_during_restore  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        updater.install()
    saved = State.load(world["tmp"] / "state" / "state.json").operation
    assert saved and saved["rollback"]["fault"] is True
    fresh = world["build"]()
    fresh.recover()
    live = docker.by_name("kamery")
    assert live is not None and live["Image"] == "sha256:old" and live["State"]["Running"]
    # still the release's fault: refused from now on, not retried every hour
    assert fresh.state.bad_versions == ["0.5.0"] and fresh.state.operation is None
    assert [c[1][0] for c in docker.calls if c[0] == "helper"].count("restore") == 1


def test_loop_finishes_a_left_over_operation_before_anything_else(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    assert not updater.start()
    original = updater.wait_healthy
    updater.wait_healthy = lambda ident: (_ for _ in ()).throw(KeyError("boom"))  # type: ignore[method-assign]
    with pytest.raises(KeyError):
        updater.install()
    updater.state.operation["step"] = "started"  # type: ignore[index]
    updater.wait_healthy = original  # type: ignore[method-assign]
    pulls = len([c for c in docker.calls if c[0] == "pull"])
    updater.tick(world["clock"]() + 10_000)
    assert updater.state.operation is None and status(world)["phase"] == "updated"
    assert docker.by_name("kamery")["Image"] == "sha256:new"  # type: ignore[index]
    assert len([c for c in docker.calls if c[0] == "pull"]) == pulls


def test_a_slow_docker_answer_does_not_condemn_a_good_release(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    updater.check()
    original_start = docker.start

    def start_and_hiccup(ident: str) -> None:
        original_start(ident)
        if docker.get(ident)["Name"] == "/kamery":
            docker.fail_inspect["kamery"] = [TimeoutError("timed out"), DockerError(500, "busy")]

    docker.start = start_and_hiccup  # type: ignore[method-assign]
    assert updater.install()
    assert docker.by_name("kamery")["Image"] == "sha256:new"  # type: ignore[index]


def test_docker_not_answering_during_the_trial_is_retried_not_held_against_it(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    updater.check()
    original_start = docker.start

    def start_then_go_silent(ident: str) -> None:
        original_start(ident)
        if docker.get(ident)["Name"] == "/kamery" and docker.get(ident)["Image"] == "sha256:new":
            docker.fail_inspect["kamery"] = [TimeoutError("timed out")] * 3

    docker.start = start_then_go_silent  # type: ignore[method-assign]
    assert not updater.install()
    live = docker.by_name("kamery")
    assert live is not None and live["Image"] == "sha256:old" and live["State"]["Running"]
    assert updater.state.bad_versions == [] and updater.state.attempts == {}
    assert updater.state.retry_after and updater.state.pending


def test_failing_to_stop_the_old_version_is_not_the_release_fault(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    updater.check()
    for _ in range(4):
        docker.fail["stop"] = DockerError(500, "cannot stop")
        updater.state.retry_after = None
        assert not updater.install()
        live = docker.by_name("kamery")
        assert live is not None and live["Image"] == "sha256:old" and live["State"]["Running"]
    assert updater.state.bad_versions == [] and updater.state.attempts == {}
    assert updater.state.pending is not None


def _restores(docker: FakeDocker) -> int:
    return [c[1][0] for c in docker.calls if c[0] == "helper"].count("restore")


def _old_is_back(docker: FakeDocker) -> None:
    live = docker.by_name("kamery")
    assert live is not None and live["Image"] == "sha256:old" and live["State"]["Running"]
    assert docker.by_name("kamery" + OLD_SUFFIX) is None
    assert docker.refs[STABLE] == "sha256:old"


def test_a_rollback_docker_does_not_let_finish_stays_recorded_and_is_redone(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    clock: Clock = world["clock"]
    docker.new_health = ["unhealthy"]
    updater = world["build"]()
    updater.check()
    down = {"on": False}
    for method in ("inspect_container", "stop", "remove", "rename", "start", "tag", "create"):
        real = getattr(docker, method)

        def refusing(*args: Any, _real: Any = real, **kwargs: Any) -> Any:
            if down["on"]:
                raise ConnectionRefusedError("docker.sock refused the connection")
            return _real(*args, **kwargs)

        setattr(docker, method, refusing)
    original = updater.wait_healthy

    def unhealthy_then_docker_goes_away(ident: str) -> tuple[bool, str]:
        result = original(ident)
        down["on"] = True  # e.g. the Docker daemon restarts
        return result

    updater.wait_healthy = unhealthy_then_docker_goes_away  # type: ignore[method-assign]
    assert not updater.install()
    # not reported as done, nothing decided, the old version not started on unrestored data
    assert updater.state.operation is not None and updater.state.bad_versions == []
    assert status(world)["phase"] == "error" and "Przywracanie" in status(world)["message"]
    down["on"] = False
    updater.tick(clock() + 10_000)  # too early: left alone
    assert updater.state.operation is not None
    clock.t = updater.recover_due
    updater.tick(clock() + 10_000)
    _old_is_back(docker)
    assert updater.state.operation is None and updater.state.bad_versions == ["0.5.0"]
    assert _restores(docker) == 1
    assert State.load(world["tmp"] / "state" / "state.json").operation is None


def test_a_failed_rename_back_is_retried_not_left_under_the_other_name(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    clock: Clock = world["clock"]
    docker.new_health = ["unhealthy"]
    updater = world["build"]()
    updater.check()
    original_rename = docker.rename
    failures = {"left": 1}

    def flaky_rename(ident: str, name: str) -> None:
        if name == "kamery" and failures["left"]:
            failures["left"] -= 1
            raise DockerError(500, "rename failed")
        original_rename(ident, name)

    docker.rename = flaky_rename  # type: ignore[method-assign]
    assert not updater.install()
    assert updater.state.operation is not None and docker.by_name("kamery") is None
    clock.t = updater.recover_due
    updater.tick(clock() + 10_000)
    _old_is_back(docker)
    assert updater.state.operation is None and updater.state.bad_versions == ["0.5.0"]
    assert _restores(docker) == 1
    updater.check()  # reads the version of the container that really runs
    assert updater.current is not None and str(updater.current) == "0.4.0"


def test_a_new_container_docker_will_not_remove_is_moved_aside(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    docker.new_health = ["unhealthy"]
    docker.fail_remove["kamery"] = DockerError(500, "device or resource busy")
    updater = world["build"]()
    updater.check()
    assert not updater.install()
    _old_is_back(docker)
    rejected = [c for c in docker.containers_by_id.values() if "odrzucona" in c["Name"]]
    assert len(rejected) == 1 and not rejected[0]["State"]["Running"]
    assert updater.state.leftovers == [rejected[0]["Id"]]
    assert updater.state.operation is None and updater.state.bad_versions == ["0.5.0"]
    world["build"]().start()  # removed once Docker lets it
    assert not [c for c in docker.containers_by_id.values() if "odrzucona" in c["Name"]]
    assert State.load(world["tmp"] / "state" / "state.json").leftovers == []


def test_the_old_version_is_not_started_before_its_data_is_restored(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    docker.new_health = ["unhealthy"]
    docker.helper_codes["restore"] = 1
    updater = world["build"]()
    updater.check()
    assert not updater.install()
    saved = State.load(world["tmp"] / "state" / "state.json").operation
    assert saved and saved["rollback"]["ran"] is True and not saved["rollback"].get("restored")
    old = docker.by_name("kamery" + OLD_SUFFIX)
    assert old is not None and not old["State"]["Running"]
    # a reboot later: Docker runs the old container, the restore now works
    old["State"]["Running"] = True
    docker.helper_codes["restore"] = 0
    calls = len(docker.calls)
    fresh = world["build"]()
    fresh.recover()
    _old_is_back(docker)
    later = docker.calls[calls:]
    restore_at = next(i for i, c in enumerate(later) if c[0] == "helper" and c[1][0] == "restore")
    assert ("stop", "kamery" + OLD_SUFFIX) in later[:restore_at]  # nothing writes meanwhile
    assert _restores(docker) == 2 and "dane przywrócone" in status(world)["message"]


def test_restoring_is_given_up_after_three_tries_and_says_where_the_backup_is(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    clock: Clock = world["clock"]
    docker.new_health = ["unhealthy"]
    docker.helper_codes["restore"] = 1
    updater = world["build"]()
    updater.check()
    updater.was_in_window = True  # no new check in between
    assert not updater.install()
    for _ in range(up.RESTORE_TRIES - 1):
        clock.t = updater.recover_due
        updater.tick(clock() + 10_000)
    _old_is_back(docker)
    assert _restores(docker) == up.RESTORE_TRIES and updater.state.operation is None
    message = status(world)["message"]
    assert "przywrócenie danych nie powiodło się" in message and "/data/.aktualizacje/" in message
    updater.check()  # still said after later checks
    assert "przywrócenie danych nie powiodło się" in status(world)["message"]


def test_a_rollback_redone_after_the_old_version_started_does_not_restore_again(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    docker.new_health = ["unhealthy"]

    def power_cut_once_the_old_version_runs(container: dict[str, Any]) -> None:
        labels = container["Config"]["Labels"]
        if labels.get(up.ROLE_LABEL) == up.ROLE_MAIN and container["Image"] == "sha256:old":
            docker.on_start.remove(power_cut_once_the_old_version_runs)
            raise KeyboardInterrupt

    docker.on_start.append(power_cut_once_the_old_version_runs)
    updater = world["build"]()
    updater.check()
    with pytest.raises(KeyboardInterrupt):
        updater.install()
    saved = State.load(world["tmp"] / "state" / "state.json").operation
    assert saved and saved["rollback"]["restored"] is True
    fresh = world["build"]()
    fresh.recover()
    _old_is_back(docker)
    assert _restores(docker) == 1
    assert fresh.state.operation is None and fresh.state.bad_versions == ["0.5.0"]


def test_a_rollback_without_the_previous_container_rejects_it_and_touches_no_container(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    docker.new_health = ["unhealthy"]
    updater = world["build"]()
    updater.check()
    original = updater.wait_healthy

    def unhealthy_and_the_old_one_deleted(ident: str) -> tuple[bool, str]:
        result = original(ident)
        old = docker.by_name("kamery" + OLD_SUFFIX)
        assert old is not None
        del docker.containers_by_id[old["Id"]]  # removed by hand meanwhile
        seen["calls"] = len(docker.calls)
        return result

    seen = {"calls": 0}
    updater.wait_healthy = unhealthy_and_the_old_one_deleted  # type: ignore[method-assign]
    assert not updater.install()
    assert updater.state.operation is None
    assert docker.by_name("kamery")["Image"] == "sha256:new"  # type: ignore[index]
    after = docker.calls[seen["calls"] :]
    assert not [c for c in after if c[0] in {"remove", "rename", "stop", "start"}]
    # rejected, and Edytuj -> Zapisz in Container Station brings 0.4.0 back
    assert "0.5.0" in updater.state.bad_versions and docker.refs[STABLE] == "sha256:old"
    assert "Edytuj → Zapisz" in status(world)["message"]
    updater.check()  # the warning stays while the rejected version runs
    assert status(world)["phase"] == "error" and "odrzucił" in status(world)["message"]


def test_an_interrupted_update_without_the_previous_container_is_left_as_it_is(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    updater.check()
    updater.wait_healthy = lambda ident: (_ for _ in ()).throw(KeyboardInterrupt())  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        updater.install()
    old = docker.by_name("kamery" + OLD_SUFFIX)
    assert old is not None
    del docker.containers_by_id[old["Id"]]
    fresh = world["build"]()
    assert not fresh.rollback(fresh.state.operation, "test", fault=False)  # type: ignore[arg-type]
    assert fresh.state.operation is None and fresh.state.bad_versions == []
    assert docker.refs[STABLE] == "sha256:new"
    assert "Container Station" in status(world)["message"]


def test_after_a_reboot_a_slow_docker_does_not_undo_a_good_update(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    clock: Clock = world["clock"]
    updater = world["build"]()
    updater.check()
    updater.wait_healthy = lambda ident: (_ for _ in ()).throw(KeyboardInterrupt())  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        updater.install()
    # Docker answers nothing at first: nothing is decided
    docker.fail_inspect["kamery"] = [TimeoutError("timed out")] * 3
    fresh = world["build"]()
    fresh.recover()
    assert fresh.state.operation is not None and _restores(docker) == 0
    assert docker.by_name("kamery")["Image"] == "sha256:new"  # type: ignore[index]
    # then one slow answer, and the new container comes back a little after the updater
    new = docker.by_name("kamery")
    assert new is not None
    new["State"]["Running"] = False
    new["HostConfig"]["RestartPolicy"] = {"Name": "unless-stopped"}
    docker.fail_inspect["kamery"] = [TimeoutError("timed out")]
    original = docker.inspect_container
    seen = {"n": 0}

    def docker_starts_it_soon(ident: str) -> dict[str, Any]:
        info = original(ident)
        if info["Name"] == "/kamery":
            seen["n"] += 1
            if seen["n"] == 2:
                docker.get(ident)["State"]["Running"] = True
                info = original(ident)
        return info

    docker.inspect_container = docker_starts_it_soon  # type: ignore[method-assign]
    fresh.was_in_window = True  # no new check in between
    clock.t = fresh.recover_due
    _, handed_over = fresh.tick(clock() + 10_000)
    assert fresh.state.operation is None and fresh.state.verified_image == "sha256:new"
    assert docker.by_name("kamery")["Image"] == "sha256:new"  # type: ignore[index]
    assert _restores(docker) == 0
    # the update finished by recover() also brings the new updater
    assert handed_over
    assert docker.by_name("kamery-aktualizator")["Image"] == "sha256:new"  # type: ignore[index]


def test_a_predecessor_does_not_overwrite_a_live_successors_status(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    _interrupted_handover(world)
    successor_container = docker.by_name("kamery-aktualizator")
    assert successor_container is not None
    successor = world["build"]()
    successor.self_id = successor_container["Id"][:12]
    original_cleanup = successor.cleanup_old_updaters

    def predecessor_restarts_now(me: dict[str, Any] | None) -> None:
        # after the power cut the old updater comes back while the successor is
        # still starting up (no tick, so no heartbeat from tick() yet) and fails
        docker.fail_inspect["kamery-aktualizator" + OLD_SUFFIX] = [TimeoutError("timed out")]
        restarted = world["build"]()
        with pytest.raises(SystemExit):
            restarted.run_forever()
        original_cleanup(me)

    successor.cleanup_old_updaters = predecessor_restarts_now  # type: ignore[method-assign]
    successor.start()
    assert status(world)["phase"] == "up-to-date" and status(world)["current"] == "0.5.0"


def test_a_handover_that_failed_half_way_takes_the_name_back_and_is_redone(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    clock: Clock = world["clock"]
    updater = world["build"]()
    updater.check()
    assert updater.install()
    updater.settled = True
    original_create = docker.create

    def created_but_no_answer(name: str, body: dict[str, Any]) -> str:
        original_create(name, body)  # Docker made it, the answer never came
        raise TimeoutError("timed out")

    docker.create = created_but_no_answer  # type: ignore[method-assign]
    assert not updater.self_update()
    docker.create = original_create  # type: ignore[method-assign]
    # the rename back hit the created container's name: still the old name
    assert _updaters(docker) == ["kamery-aktualizator", "kamery-aktualizator" + OLD_SUFFIX]
    assert updater.handover_due is not None
    clock.t = updater.handover_due
    updater.was_in_window = True
    _, handed_over = updater.tick(clock() + 10_000)
    assert handed_over
    new = docker.by_name("kamery-aktualizator")
    assert new is not None and new["Image"] == "sha256:new" and new["State"]["Running"]


def test_a_failed_handover_that_could_not_take_the_name_back_does_so_later(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    clock: Clock = world["clock"]
    updater = world["build"]()
    updater.check()
    assert updater.install()
    updater.settled = True
    docker.on_start.clear()  # the new updater never reports ready (DockerError 504)
    docker.fail_remove["kamery-aktualizator"] = DockerError(500, "device or resource busy")
    assert not updater.self_update()
    # the successor stays under the name, so this updater is still the old name
    assert _updaters(docker) == ["kamery-aktualizator", "kamery-aktualizator" + OLD_SUFFIX]
    assert updater.state.self_update_failed == "sha256:new"
    assert updater.handover_due is not None
    clock.t = updater.handover_due
    updater.was_in_window = True
    _, handed_over = updater.tick(clock() + 10_000)
    assert not handed_over  # the image that failed is not tried again
    assert _updaters(docker) == ["kamery-aktualizator"]
    me = docker.by_name("kamery-aktualizator")
    assert me is not None and me["Image"] == "sha256:old"


def test_a_release_withdrawn_before_the_window_is_not_installed_while_github_is_away(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    clock: Clock = world["clock"]
    moment: dict[str, datetime] = world["moment"]
    releases: dict[str, bytes] = world["releases"]
    moment["now"] = datetime(2026, 12, 17, 21, 0).astimezone()
    updater = world["build"]()
    updater.check()
    assert updater.state.pending is not None  # scheduled for the window
    github = updater.fetch

    def away(url: str, max_bytes: int) -> bytes:
        raise OSError("network is unreachable")

    # the owner withdraws the release; at 03:00 GitHub cannot be reached
    del releases[f"{API}/repos/{REPO}/releases/latest"]
    updater.fetch = away
    clock.t += 6 * 3600
    moment["now"] = datetime(2026, 12, 18, 3, 0).astimezone()
    updater.tick(clock() + 10_000)
    assert docker.by_name("kamery")["Image"] == "sha256:old"  # type: ignore[index]
    assert not any(call[0] == "pull" for call in docker.calls)
    assert "potwierdzić wydania" in status(world)["message"]
    # an hour later GitHub answers: the release is gone, nothing is installed
    updater.fetch = github
    clock.t += 3601
    moment["now"] = datetime(2026, 12, 18, 4, 1).astimezone()
    updater.tick(clock() + 10_000)
    assert docker.by_name("kamery")["Image"] == "sha256:old"  # type: ignore[index]
    assert updater.state.pending is None
    assert status(world)["phase"] == "up-to-date"


def test_a_release_seen_hours_ago_is_installed_once_github_confirms_it(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    clock: Clock = world["clock"]
    moment: dict[str, datetime] = world["moment"]
    moment["now"] = datetime(2026, 12, 17, 21, 0).astimezone()
    updater = world["build"]()
    updater.check()
    clock.t += 6 * 3600
    moment["now"] = datetime(2026, 12, 18, 3, 0).astimezone()
    updater.was_in_window = True  # no check when the window opens: only the confirmation
    updater.tick(clock() + 10_000)
    assert docker.by_name("kamery")["Image"] == "sha256:new"  # type: ignore[index]


def test_a_postponed_self_update_is_tried_again(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    clock: Clock = world["clock"]
    updater = world["build"]()
    updater.check()
    assert updater.install()
    docker.fail_inspect["kamery-aktualizator"] = [TimeoutError("timed out")]
    assert not updater.self_update()  # postponed
    assert updater.state.self_update_failed is None and updater.handover_due is not None
    updater.was_in_window = True
    _, handed_over = updater.tick(clock() + 10_000)
    assert not handed_over  # not yet
    clock.t = updater.handover_due
    _, handed_over = updater.tick(clock() + 10_000)
    assert handed_over
    assert docker.by_name("kamery-aktualizator")["Image"] == "sha256:new"  # type: ignore[index]


def test_a_silent_docker_during_the_handover_is_not_held_against_the_new_updater(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    updater.check()
    assert updater.install()
    original_create = docker.create

    def silent(name: str, body: dict[str, Any]) -> str:
        raise TimeoutError("timed out")

    docker.create = silent  # type: ignore[method-assign]
    assert not updater.self_update()
    docker.create = original_create  # type: ignore[method-assign]
    assert updater.state.self_update_failed is None and updater.handover_due is not None
    assert _updaters(docker) == ["kamery-aktualizator"]  # renamed back


def test_after_a_reboot_silence_during_the_trial_does_not_undo_a_good_update(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    clock: Clock = world["clock"]
    updater = world["build"]()
    updater.check()
    updater.wait_healthy = lambda ident: (_ for _ in ()).throw(KeyboardInterrupt())  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        updater.install()
    fresh = world["build"]()
    original = fresh.wait_healthy

    def silent_once(ident: str) -> tuple[bool, str]:
        fresh.wait_healthy = original  # type: ignore[method-assign]
        raise TimeoutError("timed out")

    fresh.wait_healthy = silent_once  # type: ignore[method-assign]
    fresh.recover()
    assert fresh.state.operation is not None and _restores(docker) == 0
    assert docker.by_name("kamery")["Image"] == "sha256:new"  # type: ignore[index]
    clock.t = fresh.recover_due
    fresh.recover()
    assert fresh.state.operation is None and fresh.state.verified_image == "sha256:new"
    assert fresh.deferrals == 0 and _restores(docker) == 0


def test_a_crash_before_the_old_container_is_removed_leaves_it_for_clean_up(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    original_remove = docker.remove

    def power_cut(ident: str, force: bool = False) -> None:
        if docker.get(ident)["Name"] == "/kamery" + OLD_SUFFIX:
            raise KeyboardInterrupt
        original_remove(ident, force)

    docker.remove = power_cut  # type: ignore[method-assign]
    updater = world["build"]()
    updater.check()
    with pytest.raises(KeyboardInterrupt):
        updater.install()
    docker.remove = original_remove  # type: ignore[method-assign]
    restarted = world["build"]()
    restarted.start()
    assert docker.by_name("kamery" + OLD_SUFFIX) is None and restarted.state.leftovers == []
    assert docker.by_name("kamery")["Image"] == "sha256:new"  # type: ignore[index]


def test_a_new_container_docker_cannot_describe_is_not_removed_unseen(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    clock: Clock = world["clock"]
    updater = world["build"]()
    updater.check()
    original_start = docker.start

    def start_then_time_out(ident: str) -> None:
        original_start(ident)
        if docker.get(ident)["Image"] == "sha256:new":
            # it runs, but the answer is lost and Docker stays slow for a while
            docker.fail_inspect["kamery"] = [TimeoutError("timed out")] * 4
            raise TimeoutError("timed out")

    docker.start = start_then_time_out  # type: ignore[method-assign]
    assert not updater.install()
    docker.start = original_start  # type: ignore[method-assign]
    assert updater.state.operation is not None and _restores(docker) == 0
    assert docker.by_name("kamery")["Image"] == "sha256:new"  # type: ignore[index]
    updater.was_in_window = True
    clock.t = updater.recover_due
    updater.tick(clock() + 10_000)
    assert updater.state.operation is None
    _old_is_back(docker)
    assert _restores(docker) == 1  # it ran, so the data is restored


def test_a_predecessor_that_cannot_inspect_itself_exits_and_says_so(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    _interrupted_handover(world, ready=False)
    docker.fail_inspect["kamery-aktualizator" + OLD_SUFFIX] = [DockerError(500, "server error")]
    restarted = world["build"]()
    calls = len(docker.calls)
    with pytest.raises(SystemExit):
        restarted.run_forever()
    assert not [c for c in docker.calls[calls:] if c[0] in {"remove", "create", "rename"}]
    assert docker.by_name("kamery-aktualizator" + OLD_SUFFIX) is not None
    assert status(world)["phase"] == "error"
    assert "nie może wystartować" in status(world)["message"]


def test_an_unknown_container_with_the_old_name_is_never_removed(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    stray = docker.add_container(
        "kamery" + OLD_SUFFIX, STABLE, {up.ROLE_LABEL: up.ROLE_MAIN, up.PROJECT_LABEL: PROJECT}
    )
    stray["State"]["Running"] = False
    world["build"]().start()
    updater = world["build"]()
    updater.check()
    assert not updater.install()
    assert docker.by_name("kamery" + OLD_SUFFIX) is stray
    assert "zajmuje kontener" in status(world)["message"]
    live = docker.by_name("kamery")
    assert live is not None and live["Image"] == "sha256:old" and live["State"]["Running"]
    assert not [c for c in docker.calls if c[0] == "pull"]


def test_install_window_opening_triggers_a_check(world: dict[str, Any]) -> None:
    world["moment"]["now"] = datetime(2026, 12, 18, 2, 0).astimezone()
    updater = world["build"]()
    assert not updater.start()
    checks = {"n": 0}
    original = updater.check

    def counting() -> None:
        checks["n"] += 1
        original()

    updater.check = counting  # type: ignore[method-assign]
    due = world["clock"]() + 10_000
    updater.tick(due)
    assert checks["n"] == 0
    world["moment"]["now"] = datetime(2026, 12, 18, 3, 1).astimezone()
    updater.tick(due)
    assert checks["n"] == 1
    updater.tick(due)
    assert checks["n"] == 1  # once per opening


# ---------------------------------------------------------------------------- self update


def test_updater_replaces_itself_after_an_update(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    updater.check()
    assert updater.install()
    assert updater.self_update()
    old = docker.by_name("kamery-aktualizator" + OLD_SUFFIX)
    new = docker.by_name("kamery-aktualizator")
    assert old is not None and old["HostConfig"]["RestartPolicy"] == {"Name": "no"}
    assert new is not None and new["Image"] == "sha256:new" and new["State"]["Running"]
    body = new["_body"]
    assert body["Cmd"] == ["python", "-m", "backend.app.updater"] and body["User"] == "0:0"
    assert body["NetworkingConfig"] == {
        "EndpointsConfig": {"kamery_default": {"Aliases": ["aktualizator", "kamery-aktualizator"]}}
    }
    assert "Hostname" not in body
    successor = world["build"]()
    successor.self_id = new["Id"][:12]
    old["State"]["Running"] = False
    successor.cleanup_old_updaters(successor.own_container())
    assert docker.by_name("kamery-aktualizator" + OLD_SUFFIX) is None
    assert not successor.self_update()


def test_updater_never_switches_to_an_image_it_did_not_install(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    docker.refs[STABLE] = "sha256:new"  # e.g. a manual import or a pull moved the tag
    docker.images_by_id["sha256:new"] = copy.deepcopy(docker.registry[DIGEST_NEW])
    updater = world["build"]()
    assert not updater.self_update()
    assert not [c for c in docker.calls if c[0] in {"create", "rename"}]
    docker.add_image("sha256:ancient", "0.3.0", "e" * 40)
    docker.refs[STABLE] = "sha256:ancient"
    updater.state.verified_image = "sha256:ancient"
    assert not updater.self_update()  # never an older updater
    assert not [c for c in docker.calls if c[0] in {"create", "rename"}]


def test_self_update_needs_the_new_updater_to_report_ready(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    docker.refs[STABLE] = "sha256:new"
    docker.images_by_id["sha256:new"] = copy.deepcopy(docker.registry[DIGEST_NEW])
    docker.on_start.clear()  # the new updater never gets through its start-up
    updater = world["build"]()
    updater.state.verified_image = "sha256:new"
    assert not updater.self_update()
    me = docker.by_name("kamery-aktualizator")
    assert me is not None and me["Image"] == "sha256:old"
    assert len([c for c in docker.containers_by_id.values() if "aktualizator" in c["Name"]]) == 1
    assert updater.state.self_update_failed == "sha256:new"


def test_failed_self_update_keeps_the_current_updater(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    docker.refs[STABLE] = "sha256:new"
    docker.images_by_id["sha256:new"] = copy.deepcopy(docker.registry[DIGEST_NEW])
    docker.fail["start"] = DockerError(500, "cannot start")
    updater = world["build"]()
    updater.state.verified_image = "sha256:new"
    assert not updater.self_update()
    me = docker.by_name("kamery-aktualizator")
    assert me is not None and me["Image"] == "sha256:old"
    assert updater.state.self_update_failed == "sha256:new"
    assert not updater.self_update()  # not retried for the same image


def _interrupted_handover(world: dict[str, Any], *, ready: bool = True) -> Updater:
    """An update, then a power cut while the updater waits for its successor."""

    docker: FakeDocker = world["docker"]
    if not ready:
        docker.on_start.clear()
    updater = world["build"]()
    updater.check()
    assert updater.install()
    updater.wait_ready = lambda new_id: (_ for _ in ()).throw(KeyboardInterrupt())  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        updater.self_update()
    predecessor = docker.by_name("kamery-aktualizator" + OLD_SUFFIX)
    assert predecessor is not None
    assert predecessor["HostConfig"]["RestartPolicy"] == {"Name": "unless-stopped"}
    return updater


def _updaters(docker: FakeDocker) -> list[str]:
    return sorted(
        c["Name"].lstrip("/")
        for c in docker.containers_by_id.values()
        if c["Config"]["Labels"].get(up.ROLE_LABEL) == up.ROLE_UPDATER
    )


def test_restarted_predecessor_steps_aside_for_a_working_successor(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    _interrupted_handover(world)
    restarted = world["build"]()  # the old updater container comes back after the power cut
    assert restarted.start()  # it ends
    old = docker.by_name("kamery-aktualizator" + OLD_SUFFIX)
    assert old is not None and old["HostConfig"]["RestartPolicy"] == {"Name": "no"}
    assert _updaters(docker) == ["kamery-aktualizator", "kamery-aktualizator" + OLD_SUFFIX]
    assert docker.by_name("kamery-aktualizator")["Image"] == "sha256:new"  # type: ignore[index]
    assert not [c for c in docker.calls if c[0] == "create" and OLD_SUFFIX in c[1]]


def test_restarted_predecessor_takes_over_from_a_broken_successor(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    _interrupted_handover(world, ready=False)
    restarted = world["build"]()
    assert not restarted.start()
    assert _updaters(docker) == ["kamery-aktualizator"]
    me = docker.by_name("kamery-aktualizator")
    assert me is not None and me["Image"] == "sha256:old"
    assert restarted.state.self_update_failed == "sha256:new"


def test_restarted_predecessor_without_a_successor_takes_its_name_back(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    updater.check()
    assert updater.install()
    original_create = docker.create

    def power_cut(name: str, body: dict[str, Any]) -> str:
        if name == "kamery-aktualizator":
            raise KeyboardInterrupt
        return original_create(name, body)

    docker.create = power_cut  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        updater.self_update()
    docker.create = original_create  # type: ignore[method-assign]
    restarted = world["build"]()
    assert restarted.start()  # renamed back, then the handover runs properly
    assert _updaters(docker) == ["kamery-aktualizator", "kamery-aktualizator" + OLD_SUFFIX]
    assert docker.by_name("kamery-aktualizator")["Image"] == "sha256:new"  # type: ignore[index]
    old = docker.by_name("kamery-aktualizator" + OLD_SUFFIX)
    assert old is not None and old["Image"] == "sha256:old"


def test_a_predecessor_whose_start_up_fails_exits_instead_of_acting(
    world: dict[str, Any],
) -> None:
    docker: FakeDocker = world["docker"]
    _interrupted_handover(world)
    docker.fail_inspect["kamery-aktualizator"] = [TimeoutError("timed out")]
    restarted = world["build"]()
    calls = len(docker.calls)
    with pytest.raises(SystemExit):
        restarted.run_forever()  # Docker's restart policy runs it again
    acted = [c for c in docker.calls[calls:] if c[0] in {"pull", "create", "stop", "rename"}]
    assert acted == [] and restarted.state.operation is None
    assert docker.by_name("kamery-aktualizator" + OLD_SUFFIX) is not None


def test_a_successor_created_but_never_started_is_simply_redone(world: dict[str, Any]) -> None:
    docker: FakeDocker = world["docker"]
    updater = world["build"]()
    updater.check()
    assert updater.install()
    original_start = docker.start

    def power_cut(ident: str) -> None:
        if docker.get(ident)["Name"] == "/kamery-aktualizator":
            raise KeyboardInterrupt
        original_start(ident)

    docker.start = power_cut  # type: ignore[method-assign]
    with pytest.raises(KeyboardInterrupt):
        updater.self_update()
    docker.start = original_start  # type: ignore[method-assign]
    restarted = world["build"]()
    assert restarted.start()  # renamed back, then the handover runs again
    assert restarted.state.self_update_failed is None
    assert _updaters(docker) == ["kamery-aktualizator", "kamery-aktualizator" + OLD_SUFFIX]
    assert docker.by_name("kamery-aktualizator")["Image"] == "sha256:new"  # type: ignore[index]


def test_loop_tick_checks_installs_and_hands_over(world: dict[str, Any]) -> None:
    updater = world["build"]()
    assert not updater.start()
    due, handed_over = updater.tick(world["clock"]())
    assert handed_over and due > world["clock"]()
    assert (world["tmp"] / "state" / "heartbeat").exists()
    assert up.check_health(world["tmp"] / "state") == 0
    assert up.check_health(world["tmp"] / "missing") == 1


# ---------------------------------------------------------------------------- pure helpers


def test_create_body_for_a_bridge_container_drops_its_own_id_alias() -> None:
    ident = "abcdef123456" + "0" * 52
    container = {
        "Id": ident,
        "Config": {"Hostname": ident[:12], "Env": ["A=1"], "Labels": {}},
        "HostConfig": {"NetworkMode": "net1"},
        "NetworkSettings": {
            "Networks": {
                "net2": {"Aliases": ["x"], "IPAddress": "172.20.0.3"},
                "net1": {"Aliases": ["svc", ident[:12]], "NetworkID": "zzz", "Links": None},
            }
        },
    }
    body = create_body(container, {"Config": {}}, "img:stable", "sha256:i")
    assert "Hostname" not in body
    assert body["NetworkingConfig"] == {"EndpointsConfig": {"net1": {"Aliases": ["svc"]}}}
    assert extra_networks(container)[1] == ("net2", {"Aliases": ["x"]})


def test_demux_logs_handles_framed_and_raw_streams() -> None:
    framed = b"\x01\0\0\0\0\0\0\x03abc" + b"\x02\0\0\0\0\0\0\x02de"
    assert demux_logs(framed) == "abcde"
    assert demux_logs(b"plain text") == "plain text"


def test_backup_and_restore_round_trip(tmp_path: Path) -> None:
    data = tmp_path / "data"
    (data / "domofon" / "state").mkdir(parents=True)
    (data / "master.key").write_bytes(b"k1")
    (data / "domofon" / "config.json").write_text("{}")
    os.chmod(data / "master.key", 0o600)
    destination = data / BACKUP_DIR / "kopie" / "kamery-0.4.0-1.tar.gz"
    make_backup(data, destination)
    assert oct(destination.stat().st_mode & 0o777) == "0o600"
    with tarfile.open(destination) as archive:
        names = archive.getnames()
    assert "master.key" in names and not any(n.startswith(BACKUP_DIR) for n in names)

    (data / "master.key").write_bytes(b"changed by the new version")
    (data / "new-file.json").write_text("{}")
    restore_backup(data, destination)
    assert (data / "master.key").read_bytes() == b"k1"
    assert not (data / "new-file.json").exists()
    assert (data / "domofon" / "config.json").read_text() == "{}"
    assert oct((data / "master.key").stat().st_mode & 0o777) == "0o600"
    assert destination.exists()


def test_broken_backup_leaves_the_data_untouched(tmp_path: Path) -> None:
    data = tmp_path / "data"
    data.mkdir()
    (data / "master.key").write_bytes(b"k1")
    broken = tmp_path / "broken.tar.gz"
    broken.write_bytes(b"\x1f\x8b not really")
    with pytest.raises((tarfile.TarError, OSError, EOFError)):
        restore_backup(data, broken)
    assert (data / "master.key").read_bytes() == b"k1"


def test_restore_ignores_unsafe_members(tmp_path: Path) -> None:
    data = tmp_path / "data"
    data.mkdir()
    archive_path = tmp_path / "evil.tar.gz"
    with tarfile.open(archive_path, "w:gz") as archive:
        info = tarfile.TarInfo("../escape.txt")
        info.size = 1
        archive.addfile(info, io.BytesIO(b"x"))
    with pytest.raises(tarfile.TarError):
        restore_backup(data, archive_path)
    assert not (tmp_path / "escape.txt").exists()


def test_only_the_newest_backups_are_kept(tmp_path: Path) -> None:
    data = tmp_path / "data"
    data.mkdir()
    (data / "a").write_text("1")
    folder = data / BACKUP_DIR / "kopie"
    for index in range(5):
        make_backup(data, folder / f"kamery-0.4.{index}-x.tar.gz")
        os.utime(folder / f"kamery-0.4.{index}-x.tar.gz", (index, index))
    assert sorted(p.name for p in folder.glob("*.tar.gz")) == [
        "kamery-0.4.2-x.tar.gz",
        "kamery-0.4.3-x.tar.gz",
        "kamery-0.4.4-x.tar.gz",
    ]


def test_backup_refuses_a_huge_volume(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    data = tmp_path / "data"
    data.mkdir()
    (data / "big").write_bytes(b"x" * 100)
    monkeypatch.setattr(up, "MAX_BACKUP_BYTES", 10)
    with pytest.raises(OSError, match="backup limit"):
        make_backup(data, data / BACKUP_DIR / "kopie" / "k.tar.gz")


def test_failed_backup_leaves_no_partial_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data = tmp_path / "data"
    (data / "domofon").mkdir(parents=True)
    (data / "domofon" / "config.json").write_text("{}")
    kopie = data / BACKUP_DIR / "kopie"
    kopie.mkdir(parents=True)
    (kopie / "kamery-0.3.9-old.tar.gz.tmp").write_bytes(b"left by a crash")
    original_add = tarfile.TarFile.add

    def full_disk(self: tarfile.TarFile, *args: Any, **kwargs: Any) -> None:
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(tarfile.TarFile, "add", full_disk)
    with pytest.raises(OSError, match="No space"):
        make_backup(data, kopie / "kamery-0.4.0-1.tar.gz")
    assert list(kopie.iterdir()) == []
    monkeypatch.setattr(tarfile.TarFile, "add", original_add)
    usage = up.shutil.disk_usage(tmp_path)
    monkeypatch.setattr(
        up.shutil, "disk_usage", lambda path: usage._replace(free=up.BACKUP_FREE_MARGIN)
    )
    with pytest.raises(OSError, match="free space"):
        make_backup(data, kopie / "kamery-0.4.0-2.tar.gz")


def test_backup_skips_files_that_vanish_meanwhile(tmp_path: Path) -> None:
    data = tmp_path / "data"
    (data / "domofon").mkdir(parents=True)
    (data / "domofon" / "config.json").write_text("{}")
    real_walk = up._walk

    def walk_with_a_vanishing_file(root: Path) -> Any:
        for path in real_walk(root):
            yield path
            if path.name == "domofon":
                ghost = root / "domofon" / ".clients.json.123.tmp"
                yield ghost  # listed, then renamed away by the running hub

    up_walk = up._walk
    try:
        up._walk = walk_with_a_vanishing_file  # type: ignore[assignment]
        make_backup(data, data / BACKUP_DIR / "kopie" / "kamery-1.tar.gz")
    finally:
        up._walk = up_walk  # type: ignore[assignment]
    with tarfile.open(data / BACKUP_DIR / "kopie" / "kamery-1.tar.gz") as archive:
        assert "domofon/config.json" in archive.getnames()


def test_helper_command_line(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    data = tmp_path / "data"
    data.mkdir()
    (data / "x").write_text("1")
    monkeypatch.setenv("DATA_DIR", str(data))
    target = data / BACKUP_DIR / "kopie" / "kamery-1.tar.gz"
    assert up.main(["backup", str(target)]) == 0 and target.exists()
    assert up.main(["restore", str(target)]) == 0
    assert up.main(["unknown"]) == 2


# ---------------------------------------------------------------------------- Docker client


class _Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args: Any) -> None:  # silence
        pass

    def address_string(self) -> str:
        return "unix"

    def _send(self, code: int, body: bytes, chunked: bool = False) -> None:
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        if chunked:
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            for part in body.split(b"\n"):
                if part:
                    piece = part + b"\n"
                    self.wfile.write(f"{len(piece):x}\r\n".encode() + piece + b"\r\n")
            self.wfile.write(b"0\r\n\r\n")
        else:
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        if self.path.startswith("/containers/json"):
            self.server.seen.append(self.path)  # type: ignore[attr-defined]
            self._send(200, b'[{"Id": "abc", "Names": ["/kamery"]}]')
        else:
            self._send(404, b'{"message": "No such container: x"}')

    def do_POST(self) -> None:  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length)
        self.server.seen.append(self.path + " " + body.decode())  # type: ignore[attr-defined]
        if self.path.startswith("/images/create"):
            stream = b'{"status": "Pulling"}\n{"status": "Downloading"}\n'
            if "bad" in self.path:
                stream += b'{"error": "manifest unknown"}\n'
            self._send(200, stream, chunked=True)
        elif "/stop" in self.path:
            self.send_response(304)
            self.end_headers()
        else:
            self._send(201, b'{"Id": "new"}')


class _UnixServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


@pytest.fixture
def unix_docker() -> Any:
    folder = tempfile.mkdtemp(prefix="dk")
    path = os.path.join(folder, "d.sock")
    server = _UnixServer(path, _Handler)
    server.seen = []  # type: ignore[attr-defined]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield Docker(path), server
    finally:
        server.shutdown()
        server.server_close()
        os.unlink(path)
        os.rmdir(folder)


def test_docker_client_over_a_unix_socket(unix_docker: Any) -> None:
    docker, server = unix_docker
    found = docker.containers({up.ROLE_LABEL: up.ROLE_MAIN})
    assert found == [{"Id": "abc", "Names": ["/kamery"]}]
    assert "filters=%7B%22label%22%3A+%5B%22pl.kamery.role%3Dmain%22%5D%7D" in server.seen[0]
    with pytest.raises(DockerError) as error:
        docker.inspect_container("x")
    assert error.value.status == 404 and "No such container" in str(error.value)
    assert docker.create("kamery", {"Image": "x"}) == "new"
    docker.stop("abc", 5)  # 304: already stopped is fine
    docker.pull("ghcr.io/o/n", "sha256:" + "1" * 64)
    with pytest.raises(DockerError, match="manifest unknown"):
        docker.pull("ghcr.io/o/bad", "sha256:" + "1" * 64)
    assert any("fromImage=ghcr.io%2Fo%2Fn&tag=sha256%3A" in s for s in server.seen)


# ---------------------------------------------------------------------------- panel status


def test_update_status_reader_passes_only_known_short_fields(tmp_path: Path) -> None:
    from backend.app.update_status import read_update_status

    assert read_update_status(None) == {"available": False}
    assert read_update_status(tmp_path / "missing.json") == {"available": False}
    path = tmp_path / "status.json"
    path.write_text("[1, 2]")
    assert read_update_status(path) == {"available": False}
    path.write_text(
        json.dumps(
            {
                "phase": "scheduled",
                "message": "x" * 900,
                "current": "0.4.0",
                "latest": "0.5.0",
                "auto_update": True,
                "window": "03:00–05:00",
                "secret": "never shown",
                "last_check_at": 5,
            }
        )
    )
    result = read_update_status(path)
    assert result["signingKeys"] == []
    data = json.loads(path.read_text())
    path.write_text(json.dumps(data | {"keys": ["dc8d524c899df948", "<script>", 7]}))
    assert read_update_status(path)["signingKeys"] == ["dc8d524c899df948"]
    path.write_text(json.dumps(data))
    result = read_update_status(path)
    assert result["available"] is True and result["phase"] == "scheduled"
    assert len(result["message"]) == 500 and result["latest"] == "0.5.0"
    assert result["autoUpdate"] is True and result["lastCheckAt"] is None
    assert "secret" not in json.dumps(result)


def test_updates_endpoint(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi.testclient import TestClient

    from backend.app.main import app
    from backend.app.settings import get_settings

    status_file = tmp_path / "status.json"
    status_file.write_text(json.dumps({"phase": "up-to-date", "message": "ok", "current": "0.4.0"}))
    monkeypatch.setenv("UPDATER_STATUS_FILE", str(status_file))
    get_settings.cache_clear()
    try:
        with TestClient(app) as client:
            body = client.get("/api/updates").json()
        assert body["available"] is True and body["current"] == "0.4.0"
        monkeypatch.setenv("UPDATER_STATUS_FILE", "")
        get_settings.cache_clear()
        with TestClient(app) as client:
            assert client.get("/api/updates").json() == {"available": False}
    finally:
        get_settings.cache_clear()


def test_create_body_keeps_cmd_with_a_custom_entrypoint() -> None:
    image = {"Config": {"Entrypoint": ["/init"], "Cmd": ["serve"], "Env": []}}
    custom = {"Config": {"Entrypoint": ["/other"], "Cmd": ["serve"], "MacAddress": ""}}
    body = create_body(custom, image, "img:stable", "sha256:i")
    assert body["Entrypoint"] == ["/other"] and body["Cmd"] == ["serve"]
    assert "MacAddress" not in body
    inherited = {"Config": {"Entrypoint": ["/init"], "Cmd": ["serve"]}}
    body = create_body(inherited, image, "img:stable", "sha256:i")
    assert "Entrypoint" not in body and "Cmd" not in body
    own_cmd = {"Config": {"Entrypoint": ["/init"], "Cmd": ["python", "-m", "x"]}}
    body = create_body(own_cmd, image, "img:stable", "sha256:i")
    assert "Entrypoint" not in body and body["Cmd"] == ["python", "-m", "x"]
