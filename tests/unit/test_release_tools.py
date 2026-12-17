"""build/release_sign.py (signing, verification of downloaded releases) and
build/public_export.py (what may reach the public repository).

Secret-looking fixtures are assembled at run time, so this file itself passes the
export scan it tests."""

import argparse
import base64
import importlib.util
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from types import ModuleType

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from backend.app import updater as up

ROOT = Path(__file__).resolve().parents[2]
AT = "@"
BEGIN = "-----BEGIN "
HOME = "/Us" + "ers/"


def load(name: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location(name, ROOT / "build" / f"{name}.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


release_sign = load("release_sign")
public_export = load("public_export")


def git(cwd: Path, *args: str) -> str:
    return subprocess.run(  # noqa: S603
        ["git", "-C", str(cwd), *args],  # noqa: S607
        check=True,
        capture_output=True,
        text=True,
    ).stdout


def add_key(folder: Path, private: Ed25519PrivateKey) -> str:
    raw = release_sign.raw_public(private.public_key())
    (folder / f"{release_sign.key_id(raw)}.pub").write_text(
        "# test key\n" + base64.b64encode(raw).decode() + "\n"
    )
    return str(release_sign.key_id(raw))


@pytest.fixture
def keys(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    folder = tmp_path / "keys"
    folder.mkdir()
    monkeypatch.setattr(release_sign, "KEYS_DIR", folder)
    return folder


def make_release(dist: Path, *signers: Ed25519PrivateKey) -> bytes:
    dist.mkdir()
    for name in release_sign.release_files("0.5.0"):
        (dist / name).write_bytes(name.encode())
    raw = release_sign.write_release(
        dist, "owner/kamery-qnap", "v0.5.0", "0.5.0", "ghcr.io/owner/kamery-qnap",
        "sha256:" + "1" * 64, "a" * 40,
    )  # fmt: skip
    (dist / "release.json.sig").write_bytes(release_sign.signature_for(list(signers), raw))
    return bytes(raw)


def verify_args(
    folder: Path, key: str, partial: bool = False, pubkey: str | None = None
) -> argparse.Namespace:
    return argparse.Namespace(folder=str(folder), key=key, partial=partial, pubkey=pubkey)


def test_signed_release_verifies_in_the_updater_and_with_verify(
    tmp_path: Path, keys: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    private = Ed25519PrivateKey.generate()
    kid = add_key(keys, private)
    dist = tmp_path / "dist"
    raw = make_release(dist, private)
    signature = (dist / "release.json.sig").read_bytes()
    # the updater accepts exactly what the release tool signs
    config = up.UpdaterConfig.from_env(
        {"UPDATE_REPO": "owner/kamery-qnap", "UPDATER_KEYS_DIR": str(keys)}
    )
    manifest = up.verify_manifest(raw, signature, up.load_keys(keys), config)
    assert str(manifest.version) == "0.5.0" and manifest.digest == "sha256:" + "1" * 64
    assert set(json.loads(raw)["files"]) == set(release_sign.release_files("0.5.0"))

    release_sign.verify(verify_args(dist, kid))
    assert "OK  kamery-qnap-0.5.0-amd64.tar" in capsys.readouterr().out
    # only the key the user expects counts (a changed checkout cannot vouch for itself)
    with pytest.raises(SystemExit, match="not signed by key"):
        release_sign.verify(verify_args(dist, "0" * 16))
    (dist / "INSTRUKCJA.md").rename(dist / "INSTRUKCJA (1).md")
    with pytest.raises(SystemExit, match="not found under their exact names"):
        release_sign.verify(verify_args(dist, kid))
    release_sign.verify(verify_args(dist, kid, partial=True))
    (dist / "docker-compose.yml").write_text("image: evil")
    with pytest.raises(SystemExit, match="differ"):
        release_sign.verify(verify_args(dist, kid, partial=True))
    (dist / "release.json").write_bytes(raw.replace(b"0.5.0", b"0.6.0"))
    with pytest.raises(SystemExit, match="INVALID"):
        release_sign.verify(verify_args(dist, kid))


def test_rotation_release_carries_both_signatures(tmp_path: Path, keys: Path) -> None:
    old, new = Ed25519PrivateKey.generate(), Ed25519PrivateKey.generate()
    old_id, new_id = add_key(keys, old), add_key(keys, new)
    raw = make_release(tmp_path / "dist", old, new)
    signature = (tmp_path / "dist" / "release.json.sig").read_bytes()
    assert release_sign.verify_bytes(raw, signature) == [old_id, new_id]
    for kid in (old_id, new_id):
        only = tmp_path / kid
        only.mkdir()
        (only / f"{kid}.pub").write_text((keys / f"{kid}.pub").read_text())
        config = up.UpdaterConfig.from_env(
            {"UPDATE_REPO": "owner/kamery-qnap", "UPDATER_KEYS_DIR": str(only)}
        )
        assert up.verify_manifest(raw, signature, up.load_keys(only), config)


def test_verify_takes_a_new_key_from_a_file_after_a_rotation(
    tmp_path: Path, keys: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    old, new = Ed25519PrivateKey.generate(), Ed25519PrivateKey.generate()
    add_key(keys, old)
    published = tmp_path / "published"
    published.mkdir()
    new_id = add_key(published, new)  # in the new release's checkout, not this old one
    dist = tmp_path / "dist"
    make_release(dist, new)
    with pytest.raises(SystemExit, match="unknown key"):
        release_sign.verify(verify_args(dist, new_id))
    release_sign.verify(verify_args(dist, new_id, pubkey=str(published / f"{new_id}.pub")))
    assert f"valid signature (key {new_id})" in capsys.readouterr().out
    with pytest.raises(SystemExit, match="not 0000000000000000"):
        release_sign.verify(verify_args(dist, "0" * 16, pubkey=str(published / f"{new_id}.pub")))


def test_publishing_needs_a_repository_the_nas_can_read(monkeypatch: pytest.MonkeyPatch) -> None:
    answers: dict[str, dict[str, object] | None] = {"repos/owner/kamery-qnap": None}
    monkeypatch.setattr(release_sign, "github_anonymously", lambda path: answers.get(path))
    monkeypatch.setattr(release_sign.time, "sleep", lambda seconds: None)
    with pytest.raises(SystemExit, match="cannot be read without logging in"):
        release_sign.check_public("owner/kamery-qnap")
    answers["repos/owner/kamery-qnap"] = {"private": True}
    with pytest.raises(SystemExit, match="Change visibility"):
        release_sign.check_public("owner/kamery-qnap")
    answers["repos/owner/kamery-qnap"] = {"private": False}
    release_sign.check_public("owner/kamery-qnap")
    answers["repos/owner/kamery-qnap/releases/latest"] = {"tag_name": "v0.4.0"}
    with pytest.raises(SystemExit, match="is v0.4.0.*do not publish it again"):
        release_sign.check_latest("owner/kamery-qnap", "v0.4.1")
    release_sign.check_latest("owner/kamery-qnap", "v0.4.0")
    # a rate limit or a server error in between is waited out
    calls = {"n": 0}

    def flaky(path: str) -> dict[str, object] | None:
        calls["n"] += 1
        if calls["n"] < 4:
            raise release_sign.Failure("HTTP 502")
        return {"tag_name": "v0.4.1"}

    monkeypatch.setattr(release_sign, "github_anonymously", flaky)
    release_sign.check_latest("owner/kamery-qnap", "v0.4.1")
    assert calls["n"] == 4


def test_signing_key_must_be_listed(
    tmp_path: Path, keys: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    private = Ed25519PrivateKey.generate()
    pem = tmp_path / "signing.pem"
    pem.write_bytes(
        private.private_bytes(
            release_sign.serialization.Encoding.PEM,
            release_sign.serialization.PrivateFormat.PKCS8,
            release_sign.serialization.NoEncryption(),
        )
    )
    pem.chmod(0o644)
    monkeypatch.setattr(release_sign, "PRIVATE_KEYS", [pem])
    with pytest.raises(SystemExit, match="readable by others"):
        release_sign.load_signing_keys()
    pem.chmod(0o600)
    with pytest.raises(SystemExit, match="no public key.*KAMERY_RELEASE_KEY"):
        release_sign.load_signing_keys()
    add_key(keys, private)
    assert len(release_sign.load_signing_keys()) == 1
    # a second key in the repository (a rotation): both must sign, or NAS units that
    # know only one of them would reject the release
    second = Ed25519PrivateKey.generate()
    add_key(keys, second)
    with pytest.raises(SystemExit, match="every key"):
        release_sign.load_signing_keys()
    pem2 = tmp_path / "second.pem"
    pem2.write_bytes(
        second.private_bytes(
            release_sign.serialization.Encoding.PEM,
            release_sign.serialization.PrivateFormat.PKCS8,
            release_sign.serialization.NoEncryption(),
        )
    )
    pem2.chmod(0o600)
    monkeypatch.setattr(release_sign, "PRIVATE_KEYS", [pem, pem2])
    assert len(release_sign.load_signing_keys()) == 2
    monkeypatch.setattr(release_sign, "PRIVATE_KEYS", [pem, pem2, pem])
    with pytest.raises(SystemExit, match="each key once"):
        release_sign.load_signing_keys()
    assert release_sign.MAX_SIGNATURES == up.MAX_SIGNATURES


def test_the_image_lock_pins_what_requirements_ask_for() -> None:
    def name(text: str) -> str:
        return re.sub(r"[-_.]+", "-", text).lower()

    pin = re.compile(r"^([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?==([^\s;\\]+)")
    lock: dict[str, str] = {}
    lines = (ROOT / "backend" / "requirements.lock").read_text().splitlines()
    for number, line in enumerate(lines):
        found = pin.match(line)
        if found:
            lock[name(found.group(1))] = found.group(2)
            assert "--hash=sha256:" in lines[number + 1], line  # every package has hashes
    for line in (ROOT / "backend" / "requirements.txt").read_text().splitlines():
        found = pin.match(line.strip())
        if found:
            wanted = name(found.group(1))
            assert lock.get(wanted) == found.group(2), (
                f"{wanted}: run make requirements-lock after changing backend/requirements.txt"
            )


def test_only_release_files_are_ever_uploaded(tmp_path: Path, keys: Path) -> None:
    dist = tmp_path / "dist"
    make_release(dist, Ed25519PrivateKey.generate())
    (dist / "SHA256SUMS").write_text("")
    assert release_sign.release_assets(dist, "0.5.0")[-3:] == [
        "release.json", "release.json.sig", "SHA256SUMS"
    ]  # fmt: skip
    (dist / "kamery-dane.tar").write_bytes(b"private")
    (dist / ".DS_Store").write_bytes(b"")
    with pytest.raises(SystemExit, match=r"\.DS_Store, kamery-dane\.tar"):
        release_sign.release_assets(dist, "0.5.0")


def test_publishing_refuses_ignored_files_in_image_folders(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "public"
    (repo / "backend").mkdir(parents=True)
    (repo / "frontend" / "node_modules").mkdir(parents=True)
    git(repo, "init", "-q")
    (repo / ".gitignore").write_text("*.enc.json\nnode_modules/\n__pycache__/\ndist/\n")
    (repo / "backend" / "app.py").write_text("")
    git(repo, "add", ".")
    monkeypatch.setattr(release_sign, "ROOT", repo)
    (repo / "frontend" / "node_modules" / "a.js").write_text("")
    (repo / "backend" / "__pycache__").mkdir()
    (repo / "backend" / "__pycache__" / "app.cpython-313.pyc").write_text("")
    (repo / "frontend" / "dist").mkdir()
    (repo / "frontend" / "dist" / "index.html").write_text("")
    assert release_sign.ignored_in_image_sources() == []  # build leftovers are fine
    (repo / "backend" / "cameras.enc.json").write_text("{}")
    assert release_sign.ignored_in_image_sources() == ["backend/cameras.enc.json"]
    # the hub's folder is its own build context: even a Finder leftover would be copied
    (repo / "backend" / "cameras.enc.json").unlink()
    (repo / "domofon-hub" / "src").mkdir(parents=True)
    (repo / ".gitignore").write_text("*.enc.json\nnode_modules/\n__pycache__/\ndist/\n.DS_Store\n")
    (repo / "domofon-hub" / "src" / ".DS_Store").write_text("")
    assert release_sign.ignored_in_image_sources() == ["domofon-hub/src/.DS_Store"]


def test_public_commits_name_only_the_github_login(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "public"
    repo.mkdir()
    git(repo, "init", "-q")
    git(repo, "config", "user.name", "owner")
    git(repo, "config", "user.email", "1+owner" + AT + "users.noreply.github.com")
    (repo / "a").write_text("a")
    git(repo, "add", "a")
    git(repo, "commit", "-qm", "a")
    monkeypatch.setattr(release_sign, "ROOT", repo)
    release_sign.check_identities("owner")
    git(repo, "tag", "-a", "v0.0.1", "-m", "ok")  # tagged as the login: fine
    release_sign.check_identities("owner")
    git(
        repo, "-c", "user.email=jan" + AT + "poczta.pl", "tag", "-a", "v0.0.2", "-m", "x"
    )  # fmt: skip
    with pytest.raises(SystemExit, match="tagger owner <jan"):
        release_sign.check_identities("owner")
    git(repo, "tag", "-d", "v0.0.2")
    git(repo, "config", "user.name", "Jan Kowalski")
    (repo / "b").write_text("b")
    git(repo, "add", "b")
    git(repo, "commit", "-qm", "b")
    with pytest.raises(SystemExit, match="author Jan Kowalski"):
        release_sign.check_identities("owner")


def test_run_reports_the_tools_own_error() -> None:
    with pytest.raises(SystemExit, match="fatal: "):
        release_sign.run("git", "rev-parse", "--verify", "v999.999.999^{commit}")


def test_export_scan_stops_on_secrets_and_private_values(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    private = tmp_path / "config.json"
    private.write_text(
        json.dumps(
            {
                "hub": {"password": "Sekretne@Haslo-1", "account": "jan" + AT + "poczta.pl"},
                "nvr": {"serial": 123456789, "port": 8000, "enabled": True},
                "hook": "http://127.0.0.1:9000/x?key=abcdef123",
                "local": "http://127.0.0.1:8090",
                "cameras": [{"url": "rtsp://viewer:Pa55%2Fw0rd" + AT + "10.77.1.10:554/ch1"}],
                "notify": {"url": "http://127.0.0.1:8123/api/webhook/kq7Zt2mWx9"},
                "headers": {"Authorization": "Bearer Zq9xWmT4pL"},
                "door": {"pin": 4321},
            }
        )
    )
    values = public_export.private_values([private])
    forms = {v for _, v in values}
    assert {"Sekretne@Haslo-1", "Sekretne%40Haslo-1", "123456789"} <= forms
    assert "http://127.0.0.1:9000/x?key=abcdef123" in forms and "abcdef123" in forms
    assert "http://127.0.0.1:8090" not in forms and "8000" not in forms
    assert {"Pa55/w0rd", "kq7Zt2mWx9", "Bearer Zq9xWmT4pL", "4321"} <= forms
    assert "viewer" in forms and "admin" not in forms
    big = "x = 1\n" * 2000
    files = {
        "ok.py": "x = 'http://127.0.0.1:8090'  # user" + AT + "nvr.home, https://u:p" + AT
        + "api.example.org, port 14321\n",
        "leak.md": "rtsp://admin:Sekretne%40Haslo-1" + AT + "cam/x\n",
        "url-password.md": "curl -u viewer:Pa55/w0rd http://cam\n",
        "webhook.yaml": "url: /api/webhook/kq7Zt2mWx9\n",
        "pin.md": "kod: 4321\n",
        "key.txt": BEGIN + "OPENSSH PRIVATE KEY-----\n",
        "pgp.txt": BEGIN + "PGP PRIVATE KEY BLOCK-----\n",
        "path.sh": "cd " + HOME + "someone\n",
        "mail.md": "kontakt: mailto:someone" + AT + "gmail.com\n",
        "lan.py": "host = '10.77.1." + "21'\n",
        "lan-doc.md": "sieć domowa 10.77.1." + "x\n",
        "master.key": "x\n",
        "configFileExport.backup": "MWPZWJGS1" + "A" * 100,
    }  # fmt: skip
    for name, text in files.items():
        (tmp_path / name).write_text(text)
    (tmp_path / "late-binary.dat").write_bytes(big.encode() + b"\0")
    (tmp_path / "link.md").symlink_to(tmp_path / "ok.py")
    monkeypatch.setattr(public_export, "ROOT", tmp_path)
    names = [*files, "late-binary.dat", "link.md"]
    subnet = public_export.parse_subnet("10.77.1.")
    joined = "\n".join(public_export.scan(names, values, subnet))
    assert "ok.py" not in joined
    assert "leak.md:1: private value" in joined
    for name in ("url-password.md", "webhook.yaml", "pin.md"):
        assert f"{name}:1: private value" in joined
    assert "key.txt:1: private key" in joined and "pgp.txt:1: private key" in joined
    assert "path.sh:1: home path" in joined and "mail.md:1: e-mail" in joined
    assert "lan.py:1: home network address" in joined
    assert "lan-doc.md:1: home network address" in joined
    assert "master.key: a file of a kind that holds secrets" in joined
    assert "configFileExport.backup: a file of a kind that holds secrets" in joined
    assert "late-binary.dat: binary file" in joined and "link.md: symbolic link" in joined
    assert "Sekretne" not in joined and "Pa55" not in joined  # values are never repeated


def test_export_scan_catches_other_encodings_names_stores_and_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import base64
    import hashlib
    import tarfile

    from cryptography.fernet import Fernet

    private = tmp_path / "hub.json"
    config = {
        "cameras": [{"url": "rtsp://admin:Kot!2024%40dom" + AT + "10.9.8.10/x"}],
        "gate": {"url": "http://10.9.8.20/relay?turn=on&pwd=Kot3lek"},
        "headers": {"Authorization": "Bearer zq8Rt5Lm2Xw"},
        "gateHeaders": {"Authorization": "Basic " + base64.b64encode(b"brama:Furtka77").decode()},
        "door": {"hikconnect": {"password": "Ab/cd?12x"}},
        "mosaic": {"broker": "mqtt://127.0.0.1:1883"},
    }  # fmt: skip
    private.write_text("\ufeff// the owner's notes\n" + json.dumps(config), encoding="utf-8")
    values = public_export.private_values([private])
    forms = {v for _, v in values}
    assert {"Kot!2024%40dom", "Kot!2024@dom", "Kot3lek", "zq8Rt5Lm2Xw", "Furtka77"} <= forms
    assert "mqtt://127.0.0.1:1883" not in forms
    # the kamery app's encrypted store, as a folder, a bundle and a folder of bundles
    key = Fernet.generate_key()
    store = tmp_path / "store"
    store.mkdir()
    (store / "master.key").write_bytes(key + b"\n")
    item = {"name": "Brama", "usernameEncrypted": Fernet(key).encrypt(b"podglad").decode(),
            "passwordEncrypted": Fernet(key).encrypt(b"Mn7!qXz").decode()}  # fmt: skip
    (store / "cameras.enc.json").write_text(json.dumps({"formatVersion": 1, "cameras": [item]}))
    bundles = tmp_path / "prywatne"
    bundles.mkdir()
    with tarfile.open(bundles / "kamery-dane-0.4.0.tar", "w") as bundle:
        for name in ("master.key", "cameras.enc.json"):
            bundle.add(store / name, arcname=name)
    for source in (store, bundles / "kamery-dane-0.4.0.tar", bundles):
        stored = {v for _, v in public_export.store_values(source)}
        assert {"podglad", "Mn7!qXz"} <= stored
    values += public_export.store_values(store)
    md5 = hashlib.md5(b"Ab/cd?12x").hexdigest()  # noqa: S324
    files = {
        "a.md": "rtsp://admin:Kot!2024%40dom" + AT + "cam.example/x\n",
        "b.py": "PASSWORD = 'Kot!2024%40dom'\n",
        "c.md": "haslo: Ab%2fcd%3f12x\n",
        "d.md": "brama?pwd=Kot3lek\n",
        "e.md": "token zq8Rt5Lm2Xw\n",
        "f.md": f"hash {md5}\n",
        "g.md": "Furtka77\n",
        "h.md": "kamera Mn7!qXz\n",
        "nvr.md": "rtsp://admin:R3alNvrPass" + AT + "nvr.example.pl/x\n",
        "fixture.md": "rtsp://admin:pa55word" + AT + "10.0.0.1/x https://u:p" + AT
        + "api.hik-connect.com http://user:${PASS}" + AT + "cam.example.pl\n",
        "npm.txt": "npm_" + "a1B2" * 9 + "\n",
        ".npmrc": "x\n",
        ".git-credentials": "x\n",
    }  # fmt: skip
    for name, text in files.items():
        (tmp_path / name).write_text(text)
    (tmp_path / "fixtures").mkdir()
    (tmp_path / "fixtures" / "nvr-10.77.1.21.json").write_text("{}")
    (tmp_path / "fixtures" / ("jan.kowalski" + AT + "gmail.com.json")).write_text("{}")
    monkeypatch.setattr(public_export, "ROOT", tmp_path)
    names = [
        *files,
        "fixtures/nvr-10.77.1.21.json",
        "fixtures/jan.kowalski" + AT + "gmail.com.json",
    ]
    joined = "\n".join(public_export.scan(names, values, public_export.parse_subnet("10.77.1.")))
    for name in ("a.md", "b.py", "c.md", "d.md", "e.md", "f.md", "g.md", "h.md"):
        assert f"{name}:1: private value" in joined
    assert "nvr.md:1: user and password in a URL for nvr.example.pl" in joined
    assert "fixture.md" not in joined
    assert "npm.txt:1: API token" in joined
    assert ".npmrc: a file of a kind" in joined and ".git-credentials: a file of a kind" in joined
    assert "nvr-10.77.1.21.json (file name): home network address" in joined
    assert "gmail.com.json (file name): e-mail address" in joined
    for secret in ("Kot", "zq8R", "Furtka", "Mn7", "R3al"):
        assert secret not in joined  # values are never repeated
    # a value the owner allows (a default that also occurs in the source)
    allow = tmp_path / "allow.txt"
    allow.write_text("# defaults\n" + hashlib.sha256(b"Kot3lek").hexdigest() + "\n")
    kept = public_export.drop_allowed(values, allow)
    assert "Kot3lek" not in {v for _, v in kept} and "zq8Rt5Lm2Xw" in {v for _, v in kept}


def test_export_collects_credentials_in_every_shape_the_hub_accepts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import base64
    import hashlib
    import tarfile

    from cryptography.fernet import Fernet

    private = tmp_path / "hub.json"
    config = {
        "cameras": [{"url": "rtsp://admin:Ab[12cd" + AT + "10.9.8.10:554/x"}],
        "gate": {"url": "http://10.9.8.20/relay?pwd=Qw+12er&turn=on"},
        "notify": {"url": "http://10.9.8.50:8123/api/webhook/przyklad-haka"},
        "hooks": [
            {"url": "http://10.9.8.51/api/webhooks/inny-hak"},
            {"url": "http://10.9.8.52/HOOKS/trzeci-hak"},
        ],
        "hikvision": {"username": "operator", "password": "Hik!vis10n"},
    }
    private.write_text(json.dumps(config))
    values = public_export.private_values([private])
    forms = {v for _, v in values}
    assert {"Ab[12cd", "Qw+12er", "Qw 12er", "webhook/przyklad-haka"} <= forms
    assert "przyklad-haka" not in forms  # a plain word only with its prefix
    assert base64.b64encode(b"operator:Hik!vis10n").decode() in forms
    assert base64.b64encode(b"admin:Ab[12cd").decode() in forms
    files = {
        "a.md": "PASSWORD = 'Ab[12cd'\n",
        "b.md": "curl 'http://brama/relay?pwd=Qw+12er'\n",
        "c.md": "POST /api/webhook/przyklad-haka\n",
        "c2.md": "the przyklad-haka camera; webhook/przyklad-haka-2\n",
        "c3.md": "webhooks/inny-hak-2 HOOKS/trzeci-hak_3\n",
        "c4.md": "POST /api/webhooks/inny-hak?x=1 and /HOOKS/trzeci-hak\n",
        "d.md": "Authorization: Basic " + base64.b64encode(b"operator:Hik!vis10n").decode() + "\n",
        "e.md": "rtsp://admin:Haslo2024$" + AT + "nvr.example.pl/x\n",
        "f.md": "rtsp://admin:R3alPass" + AT + "[2a02:1234:5678::5]:554/x\n",
        "g.md": "http://user:${PASS}" + AT + "nvr.example.pl/ http://u:***" + AT
        + "nvr.example.pl/\n",
    }  # fmt: skip
    for name, text in files.items():
        (tmp_path / name).write_text(text)
    monkeypatch.setattr(public_export, "ROOT", tmp_path)
    joined = "\n".join(public_export.scan(list(files), values))
    for name in ("a.md", "b.md", "c.md", "d.md"):
        assert f"{name}:1: private value" in joined
    assert "e.md:1: user and password in a URL" in joined
    assert "f.md:1: user and password in a URL for [2a02:1234:5678::5]" in joined
    assert "g.md" not in joined and "c2.md" not in joined and "c3.md" not in joined
    assert "c4.md:1: private value" in joined
    # a URL written with spaces around it, and query secrets behind a [ in the password
    odd = tmp_path / "odd.json"
    odd.write_text(
        json.dumps(
            {
                "cameras": [
                    {"url": "  rtsp://podglad:Secr3tPw" + AT + "10.9.8.11/x"},
                    {"url": "\u00a0\ufeffrtsp://ogrodnik:Wq9Lp2Zx" + AT + "10.9.8.12/x\u3000"},
                ],
                "gate": {"url": "http://admin:Ab[12cd" + AT + "10.9.8.20/relay?token=Zm9vYmFy123"},
                "notify": {"url": "http://a:Ab]12cd" + AT + "10.9.8.50/api/webhook/kq7Zt2mWx9Lp"},
            }
        )
    )
    odd_forms = {v for _, v in public_export.private_values([odd])}
    assert {
        "Secr3tPw",
        "podglad",
        "Zm9vYmFy123",
        "kq7Zt2mWx9Lp",
        "Wq9Lp2Zx",
        "ogrodnik",
    } <= odd_forms
    assert base64.b64encode(b"podglad:Secr3tPw").decode() in odd_forms
    # a store folder that holds bundles and a stray master.key: the bundles still count
    key = Fernet.generate_key()
    data = tmp_path / "data"
    data.mkdir()
    (data / "master.key").write_bytes(key + b"\n")
    item = {"usernameEncrypted": Fernet(key).encrypt(b"podglad").decode(),
            "passwordEncrypted": Fernet(key).encrypt(b"Mn7!qXz").decode()}  # fmt: skip
    (data / "cameras.enc.json").write_text(json.dumps({"cameras": [item]}))
    (data / "config.json").write_text("// the hub reads comments\n{}")
    folder = tmp_path / "prywatne"
    folder.mkdir()
    with tarfile.open(folder / "kamery-dane-0.4.0.tar", "w") as bundle:
        bundle.add(data / "master.key", arcname="master.key")
        bundle.add(data / "cameras.enc.json", arcname="cameras.enc.json")
        bundle.add(data / "config.json", arcname="domofon/config.json")
    (folder / "master.key").write_bytes(Fernet.generate_key())
    assert "Mn7!qXz" in {v for _, v in public_export.store_values(folder)}
    # a bundle with only the hub's files (no encrypted store) is read as it is
    hub_only = tmp_path / "hub-only"
    hub_only.mkdir()
    (hub_only / "config.json").write_text('{"server": {"token": "przyklad-tokenu-huba"}}')
    with tarfile.open(folder / "kamery-dane-0.4.0-domofon.tar", "w") as bundle:
        bundle.add(hub_only / "config.json", arcname="domofon/config.json")
    store = {v for _, v in public_export.store_values(folder)}
    assert {"Mn7!qXz", "przyklad-tokenu-huba"} <= store
    (data / "cameras.enc.json").unlink()
    with pytest.raises(ValueError, match="no kamery-dane"):
        public_export.store_values(data)
    # the allow list takes the line shasum prints, and refuses anything else
    allow = tmp_path / "allow.txt"
    allow.write_text(hashlib.sha256(b"Qw+12er").hexdigest() + "  -\n")
    assert "Qw+12er" not in {v for _, v in public_export.drop_allowed(values, allow)}
    allow.write_text("Qw+12er\n")
    with pytest.raises(ValueError, match="not a SHA-256 hash"):
        public_export.drop_allowed(values, allow)


def test_home_network_setting_is_read_the_way_people_write_it() -> None:
    expected = public_export.ipaddress.ip_network("10.77.1.0/24")
    for written in ("10.77.1.", "10.77.1", " 10.77.1.   ", "10.77.1.0/24", "10.77.1.9/24"):
        assert public_export.parse_subnet(written) == expected
    assert public_export.parse_subnet("10.77.") == public_export.ipaddress.ip_network(
        "10.77.0.0/16"
    )
    for wrong in ("10.77.1.*", "home", "", "::1/64", "0.0.0.0/0", "10.77.1.0", "10.77.1.0/31"):
        with pytest.raises(ValueError):
            public_export.parse_subnet(wrong)
    # not octet-aligned: addresses are checked one by one
    lan = public_export.parse_subnet("10.77.0.0/23")
    assert public_export._in("10.77.1.200", lan) and not public_export._in("10.77.2.1", lan)


def test_everything_the_export_would_publish_passes_its_own_scan() -> None:
    patterns = [
        line.strip()
        for line in public_export.EXCLUDE_FILE.read_text().splitlines()
        if line.strip() and not line.startswith("#")
    ]
    paths = [p for p in public_export.git_files() if not public_export.excluded(p, patterns)]
    # the owner's home network comes from the environment, never from this file
    home = os.environ.get("KAMERY_PRIVATE_SUBNET")
    subnet = public_export.parse_subnet(home) if home else None
    assert list(public_export.scan(paths, [], subnet)) == []


def test_export_refuses_to_run_without_the_private_checks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    target = tmp_path / "public"
    target.mkdir()
    monkeypatch.setattr(sys, "argv", ["public_export.py", str(target)])
    assert public_export.main() == 2
    assert "--private-json" in capsys.readouterr().err
    monkeypatch.setattr(
        sys, "argv", ["public_export.py", str(target), "--private-subnet", "10.77.1.*"]
    )
    assert public_export.main() == 2


def test_export_mirrors_into_a_working_copy_and_keeps_ignored_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "source"
    (source / "docs").mkdir(parents=True)
    (source / ".gitignore").write_text(".venv/\ndist/\n")
    (source / "Makefile").write_text("all:\n")
    (source / "docs" / "a.md").write_text("a\n")
    monkeypatch.setattr(public_export, "ROOT", source)
    target = tmp_path / "public"
    target.mkdir()
    git(target, "init", "-q")
    (target / "stale.txt").write_text("from an older export")
    (target / "old").mkdir()
    (target / "old" / "gone.md").write_text("x")
    git(target, "add", "-A")
    git(
        target, "-c", "user.name=t", "-c", "user.email=t" + AT + "example.com", "commit", "-qm", "x"
    )
    (target / ".venv").mkdir()
    (target / ".venv" / "python").write_text("tool")
    (target / "dist").mkdir()
    (target / "dist" / "release.json").write_text("{}")
    (target / "notes.txt").write_text("the owner's draft, never committed")
    paths = [".gitignore", "Makefile", "docs/a.md"]
    copied, removed, problems = public_export.mirror(paths, target)
    assert (copied, sorted(removed)) == (3, ["old/gone.md", "stale.txt"])
    assert problems == [
        "notes.txt: not exported, yet it would be committed (move it out of the public copy, "
        "or let the export include it)"
    ]
    assert (target / "notes.txt").exists()  # not in git: reported, never deleted
    assert (target / "Makefile").read_text() == "all:\n"
    assert not (target / "stale.txt").exists() and not (target / "old").exists()
    assert (target / ".venv" / "python").exists() and (target / "dist" / "release.json").exists()
    assert (target / ".git").is_dir()
    (target / "notes.txt").unlink()
    assert public_export.mirror(paths, target) == (0, [], [])


def test_export_mirror_handles_renames_swaps_and_files_an_old_ignore_kept_out(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "source"
    (source / "tool").mkdir(parents=True)
    (source / "README.md").write_text("readme\n")
    (source / "docs").write_text("now a file\n")
    (source / "tool" / "a.txt").write_text("a\n")
    monkeypatch.setattr(public_export, "ROOT", source)
    target = tmp_path / "public"
    (target / "docs").mkdir(parents=True)
    (target / "tool").mkdir()
    git(target, "init", "-q")
    (target / "Readme.md").write_text("old spelling\n")
    (target / "docs" / "x.md").write_text("x\n")
    (target / "tool" / ".gitignore").write_text("creds.json\n")
    git(target, "add", "-A")
    git(
        target, "-c", "user.name=t", "-c", "user.email=t" + AT + "example.com", "commit", "-qm", "x"
    )
    (target / "tool" / "creds.json").write_text("{}")  # the owner's, kept out by that ignore
    copied, removed, problems = public_export.mirror(["README.md", "docs", "tool/a.txt"], target)
    assert public_export.exists_exactly(target, "README.md")
    assert not public_export.exists_exactly(target, "Readme.md")
    assert (target / "README.md").read_text() == "readme\n" and (target / "docs").is_file()
    assert problems == [
        "tool/creds.json: not exported, yet it would be committed (move it out of the public "
        "copy, or let the export include it)"
    ]
    assert (target / "tool" / "creds.json").exists()  # reported, never deleted
    assert sorted(removed) == ["Readme.md", "docs/x.md", "tool/.gitignore"]
    # a committed file that becomes a folder is replaced without a bogus report
    (target / "tool" / "creds.json").unlink()
    (target / "guide").write_text("a file\n")
    git(target, "add", "-A")
    git(
        target, "-c", "user.name=t", "-c", "user.email=t" + AT + "example.com", "commit", "-qm", "y"
    )
    (source / "guide").mkdir()
    (source / "guide" / "f.md").write_text("f\n")
    paths = ["README.md", "docs", "tool/a.txt", "guide/f.md"]
    copied, removed, problems = public_export.mirror(paths, target)
    assert problems == [] and removed == ["guide"] and (target / "guide" / "f.md").is_file()


def test_public_copy_identity_is_checked_before_anything_is_committed(tmp_path: Path) -> None:
    target = tmp_path / "public"
    target.mkdir()
    git(target, "init", "-q")
    git(target, "config", "user.name", "owner")
    git(target, "config", "user.email", "Jan.Kowalski" + AT + "icloud.com")
    assert public_export.identity_problems(target) == [
        "git config user.name / user.email: owner <Ja***>"
    ]
    git(target, "config", "user.email", "12+owner" + AT + "users.noreply.github.com")
    assert public_export.identity_problems(target) == []
    (target / "a").write_text("a")
    git(target, "add", "a")
    git(target, "-c", "user.name=Jan Kowalski", "commit", "-qm", "a")
    assert "commit author: Jan Kowalski <12***>" in public_export.identity_problems(target)
    git(
        target, "-c", "user.name=Jan Kowalski", "-c", "user.email=jan" + AT + "poczta.pl",
        "tag", "-a", "v0.0.1", "-m", "x",
    )  # fmt: skip
    assert "tag: Jan Kowalski <ja***>" in public_export.identity_problems(target)
    assert public_export.install_hook(target) is None
    hook = target / ".git" / "hooks" / "pre-push"
    assert public_export.HOOK_MARK in hook.read_text() and hook.stat().st_mode & 0o111
    hook.write_text("#!/bin/sh\nexit 0\n")  # the owner's own hook stays, and blocks
    problem = public_export.install_hook(target)
    assert problem is not None and "--check-identities" in problem
    assert hook.read_text() == "#!/bin/sh\nexit 0\n"
    hook.write_text("#!/bin/sh\npython3 x.py --check-identities . || exit 1\n")
    assert public_export.install_hook(target) is None  # it already runs the check
    shared = tmp_path / "shared-hooks"
    shared.mkdir()
    git(target, "config", "core.hooksPath", str(shared))
    assert public_export.install_hook(target) is not None  # a folder other repositories use
    assert not (shared / "pre-push").exists()


def test_export_never_includes_private_files() -> None:
    patterns = [
        line.strip()
        for line in public_export.EXCLUDE_FILE.read_text().splitlines()
        if line.strip() and not line.startswith("#")
    ]
    assert public_export.excluded("docs/private/QNAP-dom.md", patterns)
    assert public_export.excluded("AGENTS.md", patterns)
    assert not public_export.excluded("docs/QNAP.md", patterns)
    assert "local.mk" not in public_export.git_files()


def test_stable_moves_before_the_release_goes_public(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # a run stopped between the two steps must leave a draft (a rerun finishes it),
    # never a public release whose :stable tag was not moved
    calls: list[tuple[str, ...]] = []
    (tmp_path / "dist" / "qnap-0.4.0").mkdir(parents=True)
    monkeypatch.setattr(release_sign, "ROOT", tmp_path)
    monkeypatch.setattr(release_sign, "load_signing_keys", lambda: [])
    monkeypatch.setattr(release_sign, "preflight", lambda tag: ("o/kamery-qnap", "0.4.0", "c" * 40))
    monkeypatch.setattr(
        release_sign, "build_and_push", lambda *a: ("ghcr.io/o/kamery-qnap", "sha256:" + "d" * 64)
    )
    monkeypatch.setattr(release_sign, "anonymous_manifest", lambda *a: None)
    monkeypatch.setattr(
        release_sign, "release_assets", lambda dist, v: ["a.tar", "release.json", "SHA256SUMS"]
    )
    monkeypatch.setattr(release_sign, "write_release", lambda *a: b"{}")
    monkeypatch.setattr(release_sign, "signature_for", lambda keys, raw: b"sig")
    monkeypatch.setattr(release_sign, "verify_bytes", lambda raw, sig: [])
    monkeypatch.setattr(release_sign, "sha256_file", lambda path: "0" * 64)
    monkeypatch.setattr(release_sign, "check_latest", lambda repo, tag: None)
    monkeypatch.setattr(
        release_sign.subprocess,
        "run",
        lambda *a, **k: subprocess.CompletedProcess(a, 1, "", "release not found"),
    )

    def record(*args: str, capture: bool = True, env: dict[str, str] | None = None) -> str:
        calls.append(args)
        return ""

    monkeypatch.setattr(release_sign, "run", record)
    release_sign.publish(argparse.Namespace(tag="v0.4.0", yes=True))
    stable = next(i for i, c in enumerate(calls) if c[:3] == ("docker", "buildx", "imagetools"))
    public = next(i for i, c in enumerate(calls) if "--draft=false" in c)
    assert stable < public
