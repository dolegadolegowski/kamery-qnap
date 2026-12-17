#!/usr/bin/env python3
"""Releases for the QNAP self-updater, made and signed on the owner's machine.

GitHub only stores what this script produced; it holds no key and runs no job
with write access. The owner's machine builds the image from the tagged
commit, pushes it to ghcr.io, signs a release.json that pins the digest it
pushed (and the hashes of the release files), publishes the GitHub release and
moves the image's "stable" tag. The NAS updaters install only releases whose
release.json carries a valid signature from a key in platform/qnap/release-keys/.

    .venv/bin/python build/release_sign.py keygen                 # once; prints the key id
    .venv/bin/python build/release_sign.py publish v0.4.1         # build, push, sign, publish
    .venv/bin/python build/release_sign.py verify DIR --key ID    # check downloaded files
    python3 build/release_sign.py verify DIR --key ID --pubkey FILE  # key not in this checkout

The private key lives outside the repository (KAMERY_RELEASE_KEY, by default
~/.config/kamery-release/signing-ed25519.pem, mode 0600). Back it up offline:
without it no new release can reach the NAS updaters. During a key rotation
KAMERY_RELEASE_KEY lists both keys (separated by ":") and every release carries a
signature from each.

publish needs: a clean checkout of the public repository at the tag (pushed to
origin; the repository must be public), `gh` logged in to the owner's account,
Docker Desktop logged in to ghcr.io with a token that may write packages, and the
`cryptography` package. verify needs only Python 3.9+ and `cryptography`.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)

ROOT = Path(__file__).resolve().parent.parent
KEYS_DIR = ROOT / "platform" / "qnap" / "release-keys"
DEFAULT_KEY = Path.home() / ".config" / "kamery-release" / "signing-ed25519.pem"
PRIVATE_KEYS = [
    Path(part).expanduser()
    for part in os.environ.get("KAMERY_RELEASE_KEY", str(DEFAULT_KEY)).split(os.pathsep)
    if part
]
FORMAT = "kamery-ed25519-v2"
MAX_SIGNATURES = 4  # the updater (backend/app/updater.py) refuses more
APP = "kamery-qnap"
TAG_RE = re.compile(r"^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")
DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
REMOTE_RE = re.compile(r"github\.com[:/]([A-Za-z0-9-]+/[A-Za-z0-9._-]+?)(?:\.git)?/?$")
BUILDER = os.environ.get("KAMERY_BUILDER", "desktop-linux")


LATEST_TRIES = 15
UTC = timezone.utc  # noqa: UP017 - datetime.UTC needs 3.11; verify runs on 3.9


class Failure(SystemExit):
    pass


def raw_public(key: Ed25519PublicKey) -> bytes:
    return key.public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)


def key_id(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()[:16]


def run(*args: str, capture: bool = True, env: dict[str, str] | None = None) -> str:
    """Run a tool; on failure stop with its own error output (not just the exit code)."""

    try:
        result = subprocess.run(  # noqa: S603 - fixed tools, no shell
            list(args),
            check=True,
            text=True,
            capture_output=capture,
            env={**os.environ, **env} if env else None,
            cwd=ROOT,
        )
    except FileNotFoundError as exc:
        raise Failure(f"{args[0]} is not installed") from exc
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or exc.stdout or "").strip() if capture else ""
        raise Failure(f"{' '.join(args[:4])} … failed ({exc.returncode})\n{detail}") from exc
    return result.stdout if capture else ""


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def load_private(path: Path) -> Ed25519PrivateKey:
    try:
        mode = path.stat().st_mode & 0o777
    except FileNotFoundError as exc:
        raise Failure(f"no signing key at {path} (set KAMERY_RELEASE_KEY)") from exc
    if mode & 0o077:
        raise Failure(f"{path} is readable by others (mode {mode:o}); chmod 600 it")
    key = serialization.load_pem_private_key(path.read_bytes(), password=None)
    if not isinstance(key, Ed25519PrivateKey):
        raise Failure(f"{path} is not an Ed25519 key")
    return key


def load_signing_keys() -> list[Ed25519PrivateKey]:
    """One private key for every public key in platform/qnap/release-keys: a NAS
    accepts a release signed by a key its image knows, and during a key rotation
    some still know only the old one, others already only the new one."""

    keys = [load_private(path) for path in PRIVATE_KEYS]
    known = public_keys()
    ids = [key_id(raw_public(key.public_key())) for key in keys]
    for index, kid in enumerate(ids):
        path = PRIVATE_KEYS[index]
        if kid not in known:
            raise Failure(
                f"signing key {kid} ({path}, from KAMERY_RELEASE_KEY) has no public key in "
                "platform/qnap/release-keys: the NAS updaters would reject its signature. "
                "After a key rotation, set KAMERY_RELEASE_KEY to the new key's file "
                "(docs/QNAP-RELEASE.md, Wymiana klucza podpisu, krok 4)."
            )
    missing = sorted(set(known) - set(ids))
    if missing:
        raise Failure(
            "every key in platform/qnap/release-keys must sign (NAS units may know only that "
            f"one); no private key for: {', '.join(missing)}. List all key files in "
            "KAMERY_RELEASE_KEY, separated by ':'."
        )
    if len(set(ids)) != len(ids) or len(ids) > MAX_SIGNATURES:
        raise Failure(f"use each key once, and at most {MAX_SIGNATURES} keys")
    return keys


def read_public(path: Path) -> tuple[str, Ed25519PublicKey]:
    """(key id, key) from a .pub file of platform/qnap/release-keys."""

    try:
        lines = [
            line
            for line in path.read_text(encoding="ascii").splitlines()
            if line.strip() and not line.startswith("#")
        ]
        public = base64.b64decode(lines[0], validate=True)
        return key_id(public), Ed25519PublicKey.from_public_bytes(public)
    except (OSError, UnicodeError, IndexError, ValueError) as exc:
        raise Failure(f"{path} is not a release public key file") from exc


def public_keys(extra: list[Path] | None = None) -> dict[str, Ed25519PublicKey]:
    keys = dict(read_public(path) for path in sorted(KEYS_DIR.glob("*.pub")))
    keys.update(read_public(path) for path in extra or [])
    return keys


def keygen(_: argparse.Namespace) -> None:
    target = PRIVATE_KEYS[0]
    if target.exists():
        raise Failure(
            f"{target} already exists; refusing to overwrite it. For a second key (rotation) "
            "run with KAMERY_RELEASE_KEY=<new file>."
        )
    key = Ed25519PrivateKey.generate()
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as handle:
        handle.write(pem)
    raw = raw_public(key.public_key())
    KEYS_DIR.mkdir(parents=True, exist_ok=True)
    public = KEYS_DIR / f"{key_id(raw)}.pub"
    public.write_text(
        "# Ed25519 public key that signs kamery-qnap releases (the private key stays\n"
        "# off GitHub). The updater installs only releases signed by a key listed here.\n"
        + base64.b64encode(raw).decode()
        + "\n",
        encoding="ascii",
    )
    print(f"private key: {target} (mode 600; back it up offline)")
    print(f"public key:  {public.relative_to(ROOT)} (commit it)")


def signature_for(keys: list[Ed25519PrivateKey], raw: bytes) -> bytes:
    """One signature per key (two during a key rotation); the updater accepts the
    release when a key it knows signed it."""

    envelope = {
        "format": FORMAT,
        "signatures": [
            {
                "key": key_id(raw_public(key.public_key())),
                "signature": base64.b64encode(key.sign(raw)).decode(),
            }
            for key in keys
        ],
    }
    return (json.dumps(envelope, indent=2) + "\n").encode()


def verify_bytes(raw: bytes, signature: bytes, extra: list[Path] | None = None) -> list[str]:
    """The ids of the keys from platform/qnap/release-keys (and extra .pub files)
    whose signatures are valid."""

    keys = public_keys(extra)
    try:
        envelope = json.loads(signature)
        if envelope.get("format") != FORMAT:
            raise TypeError(envelope.get("format"))
        entries = [
            (str(item["key"]), base64.b64decode(item["signature"], validate=True))
            for item in envelope["signatures"]
        ]
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError) as exc:
        raise Failure("unreadable signature file") from exc
    valid = []
    for kid, sig in entries:
        if kid not in keys:
            continue
        try:
            keys[kid].verify(sig, raw)
        except InvalidSignature as exc:
            raise Failure("INVALID signature: do not use these files") from exc
        valid.append(kid)
    if not valid:
        raise Failure("signature made with an unknown key")
    return valid


def verify(args: argparse.Namespace) -> None:
    """Check a downloaded release: the signature by the expected key, then every file
    it lists. The expected key id comes from outside this checkout (the panel of the
    running app shows it), so a public key swapped in a fresh checkout is caught. A
    swapped script is not: run this from a checkout that is already trusted."""

    folder = Path(args.folder).expanduser()
    extra = [Path(args.pubkey).expanduser()] if args.pubkey else []
    if extra and read_public(extra[0])[0] != args.key:
        raise Failure(
            f"{extra[0]} holds key {read_public(extra[0])[0]}, not {args.key}: take the "
            "public key file whose id the panel shows"
        )
    raw = (folder / "release.json").read_bytes()
    valid = verify_bytes(raw, (folder / "release.json.sig").read_bytes(), extra)
    if args.key not in valid:
        raise Failure(
            f"the release is not signed by key {args.key} (signed by: {', '.join(valid)}). "
            "Compare with the key shown in the panel: O aplikacji → Aktualizacje."
        )
    manifest = json.loads(raw)
    print(f"valid signature (key {args.key}): {APP} {manifest['version']}")
    print(f"image: {manifest['image']}@{manifest['digest']}")
    bad = missing = 0
    for name, expected in sorted((manifest.get("files") or {}).items()):
        path = folder / name
        if not path.exists():
            missing += 1
            print(f"  MISSING {name}")
            continue
        ok = sha256_file(path) == expected
        bad += not ok
        print(f"  {'OK ' if ok else 'BAD'} {name}")
    if bad:
        raise Failure(f"{bad} file(s) differ from the signed release: do not use them")
    if missing and not args.partial:
        raise Failure(
            f"{missing} file(s) not found under their exact names (renamed by the browser?); "
            "use --partial to check only the files present"
        )


# ---------------------------------------------------------------------------- publish


def origin_repo() -> str:
    url = run("git", "remote", "get-url", "origin").strip()
    match = REMOTE_RE.search(url)
    if not match:
        raise Failure(f"origin is not a GitHub repository: {url}")
    return match.group(1)


def preflight(tag: str) -> tuple[str, str, str]:
    """(repo, version, commit) after checking the checkout really is the tag."""

    if not TAG_RE.match(tag):
        raise Failure(f"tag must look like v1.2.3: {tag}")
    version = tag[1:]
    code_version = re.search(
        r'VERSION = "(.+)"', (ROOT / "backend" / "app" / "version.py").read_text()
    )
    if not code_version or code_version.group(1) != version:
        raise Failure(f"backend/app/version.py says {code_version and code_version.group(1)}")
    if run("git", "status", "--porcelain").strip():
        raise Failure("the checkout has uncommitted or untracked files")
    stray = ignored_in_image_sources()
    if stray:
        raise Failure(
            "ignored files in folders the image is built from (move them out first): "
            + ", ".join(stray[:10])
        )
    commit = run("git", "rev-parse", "HEAD").strip()
    tagged = run("git", "rev-parse", f"{tag}^{{commit}}").strip()
    if commit != tagged:
        raise Failure(f"HEAD is {commit[:12]}, but {tag} is {tagged[:12]}: check out the tag")
    repo = origin_repo()
    check_identities(repo.split("/")[0])
    check_public(repo)
    remote = run("git", "ls-remote", "origin", f"refs/tags/{tag}^{{}}", f"refs/tags/{tag}")
    remote_commits = {line.split()[0] for line in remote.splitlines() if line.strip()}
    if commit not in remote_commits:
        raise Failure(f"{tag} is not pushed to origin ({repo}) at {commit[:12]}")
    return repo, version, commit


def github_anonymously(path: str) -> dict[str, object] | None:
    """GET api.github.com without logging in, the way the NAS asks (None: 404)."""

    request = urllib.request.Request(  # noqa: S310 - fixed https API URL
        f"https://api.github.com/{path}",
        headers={"Accept": "application/vnd.github+json", "User-Agent": f"{APP}-release"},
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:  # noqa: S310
            data = json.loads(response.read(1024 * 1024))
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return None
        if exc.code in (403, 429) and exc.headers.get("X-RateLimit-Remaining") == "0":
            reset = exc.headers.get("X-RateLimit-Reset") or ""
            when = datetime.fromtimestamp(int(reset)).strftime("%H:%M") if reset.isdigit() else "?"
            raise Failure(
                f"api.github.com/{path}: the limit for requests without logging in is used "
                f"up; try again after {when}"
            ) from exc
        raise Failure(f"api.github.com/{path}: HTTP {exc.code}") from exc
    except (urllib.error.URLError, OSError, ValueError) as exc:
        raise Failure(f"api.github.com/{path}: {exc}") from exc
    return data if isinstance(data, dict) else {}


# folders the images are built from, and what may sit there untracked
IMAGE_SOURCES = ("backend", "frontend", "domofon-hub", "platform")
BUILD_LEFTOVERS = re.compile(
    r"(^|/)(node_modules|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.pnpm-store)(/|$)"
    r"|\.py[cod]$|\.tsbuildinfo$|(^|/)\.DS_Store$"
    # a local frontend build: .dockerignore keeps it out of the image
    r"|^frontend/dist/"
)


def ignored_in_image_sources() -> list[str]:
    """git status does not show ignored files, but a build may still read them: a
    stray configuration or data file there would be baked into the public image."""

    listed = run(
        "git", "ls-files", "--others", "--ignored", "--exclude-standard", "--", *IMAGE_SOURCES
    )
    # domofon-hub is copied through its own build context (--build-context domofon=…),
    # which the main .dockerignore does not filter: nothing ignored may sit there
    return sorted(
        p
        for p in listed.splitlines()
        if p and (p.startswith("domofon-hub/") or not BUILD_LEFTOVERS.search(p))
    )


def check_public(repo: str) -> None:
    """The NAS reads releases without logging in: a private repository looks to it
    like one without releases, and no update would ever arrive."""

    info = github_anonymously(f"repos/{repo}")
    if info is None or info.get("private"):
        raise Failure(
            f"github.com/{repo} cannot be read without logging in. The NAS updaters need it "
            "public: Settings → General → Danger Zone → Change visibility → Public."
        )


def check_latest(repo: str, tag: str) -> None:
    """After publishing: GitHub's "latest" release, asked anonymously, is this one."""

    seen: object = None
    for attempt in range(LATEST_TRIES):
        if attempt:
            time.sleep(10)  # GitHub caches anonymous answers for up to a minute
        try:
            latest = github_anonymously(f"repos/{repo}/releases/latest") or {}
        except Failure as exc:
            seen = f"no answer ({exc})"
            continue
        seen = latest.get("tag_name")
        if seen == tag:
            return
    raise Failure(
        f"{tag} is published and :stable moved, but GitHub's latest release, asked without "
        f"logging in, is {seen}. Check on the release page that {tag} is marked Latest; "
        "do not publish it again."
    )


def check_identities(owner: str) -> None:
    """Every commit in the public history names the GitHub login and its noreply
    address, never the computer account's real name or a private e-mail."""

    problems = set()
    tags = run(
        "git", "for-each-ref", "refs/tags",
        "--format=%(objecttype)%1f%(taggername)%1f%(taggeremail)",
    )  # fmt: skip
    for line in tags.splitlines():
        kind, tagger, tagger_mail = line.split("\x1f")
        if kind == "tag" and (
            tagger != owner or not tagger_mail.strip("<>").endswith("@users.noreply.github.com")
        ):
            problems.add(f"tagger {tagger} <{tagger_mail.strip('<>')}>")
    log = run("git", "log", "--format=%an%x1f%ae%x1f%cn%x1f%ce")
    for line in log.splitlines():
        author, author_mail, committer, committer_mail = line.split("\x1f")
        if author != owner or not author_mail.endswith("@users.noreply.github.com"):
            problems.add(f"author {author} <{author_mail}>")
        web_ui = committer == "GitHub" and committer_mail == "noreply@github.com"
        if not web_ui and (
            committer != owner or not committer_mail.endswith("@users.noreply.github.com")
        ):
            problems.add(f"committer {committer} <{committer_mail}>")
    if problems:
        raise Failure(
            "commits must name only the GitHub login and its noreply address; found: "
            + "; ".join(sorted(problems))
            + f". Set git config user.name {owner} and user.email to the noreply address."
        )


def anonymous_manifest(image: str, digest: str) -> None:
    """The NAS pulls without logging in: ask ghcr.io for the manifest the same way
    (an anonymous token, then the manifest by digest)."""

    registry, _, path = image.partition("/")
    scope = urllib.parse.quote(f"repository:{path}:pull", safe=":/")
    try:
        with urllib.request.urlopen(  # noqa: S310 - fixed https registry URL
            f"https://{registry}/token?scope={scope}&service={registry}", timeout=30
        ) as response:
            token = str(json.loads(response.read(64 * 1024))["token"])
        request = urllib.request.Request(  # noqa: S310
            f"https://{registry}/v2/{path}/manifests/{digest}",
            method="HEAD",
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": ", ".join(
                    [
                        "application/vnd.oci.image.manifest.v1+json",
                        "application/vnd.docker.distribution.manifest.v2+json",
                        "application/vnd.oci.image.index.v1+json",
                        "application/vnd.docker.distribution.manifest.list.v2+json",
                    ]
                ),
            },
        )
        with urllib.request.urlopen(request, timeout=30) as response:  # noqa: S310
            served = response.headers.get("Docker-Content-Digest")
    except (urllib.error.URLError, OSError, ValueError, KeyError) as exc:
        raise Failure(f"anonymous request for {image}@{digest} failed: {exc}") from exc
    if served and served != digest:
        raise Failure(f"ghcr.io served {served} for {digest}")


def image_info(ref: str) -> dict[str, object]:
    out = run("docker", "buildx", "imagetools", "inspect", ref, "--format", "{{json .Image}}")
    data = json.loads(out)
    if "config" not in data and len(data) == 1:  # a one-platform index
        data = next(iter(data.values()))
    return dict(data)


def build_and_push(repo: str, version: str, commit: str) -> tuple[str, str]:
    """Build the release files and push the amd64 image; returns (image, digest)."""

    image = f"ghcr.io/{repo.lower()}"
    run("make", "qnap-release", f"QNAP_REPO={repo}", capture=False)
    with tempfile.TemporaryDirectory() as folder:
        metadata = Path(folder) / "metadata.json"
        run(
            "docker", "buildx", "build", "--builder", BUILDER,
            "--platform", "linux/amd64", "--provenance=false", "--sbom=false",
            "-f", "build/Qnap.Dockerfile", "--build-context", "domofon=domofon-hub",
            "--build-arg", f"APP_VERSION={version}", "--build-arg", f"VCS_REF={commit}",
            "--build-arg", f"SOURCE_REPO={repo}",
            "-t", f"{image}:{version}", "--push", "--metadata-file", str(metadata), ".",
            capture=False,
        )  # fmt: skip
        digest = str(json.loads(metadata.read_text()).get("containerimage.digest") or "")
    if not DIGEST_RE.match(digest):
        raise Failure(f"no image digest from the push ({digest!r})")
    info = image_info(f"{image}@{digest}")
    config = info.get("config")
    labels = (config.get("Labels") if isinstance(config, dict) else None) or {}
    wanted = {
        "org.opencontainers.image.version": version,
        "org.opencontainers.image.revision": commit,
        "org.opencontainers.image.source": f"https://github.com/{repo}",
    }
    wrong = [k for k, v in wanted.items() if labels.get(k) != v]
    if wrong or info.get("os") != "linux" or info.get("architecture") != "amd64":
        raise Failure(f"the pushed image is not what was built: {', '.join(wrong) or 'platform'}")
    return image, digest


def release_files(version: str) -> list[str]:
    """The files `make qnap-release` builds; nothing else is ever uploaded."""

    return [f"kamery-qnap-{version}-amd64.tar", "docker-compose.yml", "INSTRUKCJA.md"]


def release_assets(dist: Path, version: str) -> list[str]:
    """What goes public: the built files and the signed description. Any other file in
    the folder (a data bundle copied there, a .DS_Store) stops the release."""

    assets = [*release_files(version), "release.json", "release.json.sig", "SHA256SUMS"]
    unexpected = sorted(p.name for p in dist.iterdir() if p.name not in assets)
    if unexpected:
        raise Failure(
            f"{dist} holds files that are not part of the release: {', '.join(unexpected)}. "
            "Move them out (never keep kamery-dane.tar there) and run this again."
        )
    return assets


def write_release(
    dist: Path, repo: str, tag: str, version: str, image: str, digest: str, commit: str
) -> bytes:
    files = {name: sha256_file(dist / name) for name in release_files(version)}
    manifest = {
        "schema": 1,
        "app": APP,
        "version": version,
        "image": image,
        "digest": digest,
        "revision": commit,
        "min_version": None,
        "files": files,
        "notes": f"https://github.com/{repo}/releases/tag/{tag}",
        "created": datetime.now(UTC).isoformat(timespec="seconds"),
    }
    raw = (json.dumps(manifest, indent=2) + "\n").encode()
    (dist / "release.json").write_bytes(raw)
    return raw


def publish(args: argparse.Namespace) -> None:
    tag = args.tag
    stray = sorted(str(p.relative_to(ROOT)) for p in (ROOT / "dist").glob("**/kamery-dane*"))
    if stray:
        raise Failure(
            "a data bundle with passwords lies in dist/ (" + ", ".join(stray) + "); "
            "move it to a private folder outside the repository first"
        )
    keys = load_signing_keys()
    repo, version, commit = preflight(tag)
    run("gh", "auth", "status")
    existing = subprocess.run(  # noqa: S603 - fixed tool, no shell
        ["gh", "release", "view", tag, "--repo", repo, "--json", "isDraft"],  # noqa: S607
        capture_output=True, text=True, cwd=ROOT, check=False,
    )  # fmt: skip
    if existing.returncode == 0 and not json.loads(existing.stdout)["isDraft"]:
        raise Failure(f"release {tag} is already published")
    image, digest = build_and_push(repo, version, commit)
    try:
        anonymous_manifest(image, digest)
    except Failure as exc:
        raise Failure(
            "the image cannot be pulled without logging in, so the NAS could not install it.\n"
            f"Make the package public once: https://github.com/users/{repo.split('/')[0]}"
            f"/packages/container/{repo.split('/')[1].lower()}/settings → Change visibility"
            " → Public, then run this again (the build is cached).\n" + str(exc)
        ) from exc
    dist = ROOT / "dist" / f"qnap-{version}"
    release_assets(dist, version)
    raw = write_release(dist, repo, tag, version, image, digest, commit)
    signature = signature_for(keys, raw)
    verify_bytes(raw, signature)
    (dist / "release.json.sig").write_bytes(signature)
    assets = release_assets(dist, version)
    (dist / "SHA256SUMS").write_text(
        "".join(f"{sha256_file(dist / name)}  {name}\n" for name in assets[:-1])
    )
    print(f"\n{APP} {version}\n  commit {commit}\n  image  {image}@{digest}")
    for name in assets:
        print(f"  file   {name}")
    if not args.yes:
        answer = input("Publish this release to the NAS updaters? [y/N] ")
        if answer.strip().lower() not in {"y", "yes", "t", "tak"}:
            raise Failure("not published")
    paths = [str(dist / name) for name in assets]
    with tempfile.TemporaryDirectory() as folder:
        notes = Path(folder) / "notes.md"
        notes.write_text(
            f"Obraz: `{image}@{digest}`, zbudowany z {commit}.\n\n"
            "Aktualizator na QNAP-ie instaluje to wydanie sam (podpis: `release.json.sig`). "
            "Instalacja i aktualizacja ręczna: `INSTRUKCJA.md`.\n"
        )
        if existing.returncode == 0:  # a draft left by an earlier, interrupted run
            run("gh", "release", "upload", tag, "--repo", repo, "--clobber", *paths, capture=False)
            # this run may have pushed another digest: the notes name the one signed now
            run("gh", "release", "edit", tag, "--repo", repo, "--notes-file", str(notes))
        else:
            run(
                "gh", "release", "create", tag, "--repo", repo, "--draft", "--verify-tag",
                "--title", f"Kamery QNAP {version}", "--notes-file", str(notes), *paths,
                capture=False,
            )  # fmt: skip
    # :stable (first installs pull it) moves while the release is still a draft: a run
    # stopped before the release is public is simply run again and moves it again
    run("docker", "buildx", "imagetools", "create", "-t", f"{image}:stable", f"{image}@{digest}")
    run("gh", "release", "edit", tag, "--repo", repo, "--draft=false", "--latest", capture=False)
    print(f"published {tag}; {image}:stable now points at {digest}")
    check_latest(repo, tag)


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    sub = parser.add_subparsers(required=True)
    sub.add_parser("keygen").set_defaults(func=keygen)
    p = sub.add_parser("publish")
    p.add_argument("tag")
    p.add_argument("--yes", action="store_true", help="do not ask before publishing")
    p.set_defaults(func=publish)
    v = sub.add_parser("verify", help="check release files downloaded into a folder")
    v.add_argument("folder")
    v.add_argument(
        "--key", required=True, help="the expected key id (panel: O aplikacji → Aktualizacje)"
    )
    v.add_argument("--partial", action="store_true", help="check only the files present")
    v.add_argument(
        "--pubkey", help="a public key file not in this checkout (its id must equal --key)"
    )
    v.set_defaults(func=verify)
    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
