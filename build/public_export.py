#!/usr/bin/env python3
"""Copy the files that may be public into the public repository's working copy.

The development repository holds more than the public one may: its history,
household notes (docs/private/), agent instructions. This script takes the
tracked and untracked-but-not-ignored files, drops the ones listed in
build/public-export.exclude, scans every file that would be published and stops
on anything that looks like a credential, a private key, a home-directory path,
an address in the home network or a value from the owner's private configuration
files, and only then mirrors the selection into PUBLIC_DIR (whose .git is left
alone). Committing and pushing stay manual steps; a pre-push hook installed in
PUBLIC_DIR refuses commits that name anyone but the GitHub login.

    python3 build/public_export.py PUBLIC_DIR --private-json FILE [...]
        --private-subnet 10.0.0.0/24 [--private-store PATH] [--private-allow FILE]
        [--dry-run]

--private-json: the owner's real configuration files (never published; JSON, also
with // comments). Their sensitive values (passwords, tokens, accounts, addresses,
serials, also the user, password and secret query values inside URLs) are read
into memory only, and the export stops if one of them appears in a file or a file
name, also URL- or JSON-escaped.
--private-subnet: the home network, as a prefix (10.0.0.) or in CIDR form
(10.0.0.0/24); no address in it may be published (tests and examples use other
ranges).
Both are required for a real export; --no-private-scan exports without them
(only for a repository that has no private configuration at all).
--private-store: the kamery app's encrypted store (a folder with master.key and
*.enc.json, a kamery-dane*.tar bundle, or a folder of such bundles): decrypted in
memory, and its camera users, passwords and hub token are checked the same way.
--private-allow: a private file of SHA-256 hashes (one per line) of collected
values that may appear anyway, e.g. a default that also occurs in the source
(printf %s VALUE | shasum -a 256).

    python3 build/public_export.py --check-identities PUBLIC_DIR

checks that every commit there names only a GitHub login and its noreply address
(what the pre-push hook runs).
"""

from __future__ import annotations

import argparse
import base64
import binascii
import fnmatch
import hashlib
import ipaddress
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import unicodedata
import urllib.parse
from collections.abc import Iterator
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parent.parent
EXCLUDE_FILE = ROOT / "build" / "public-export.exclude"

ALLOWED_EMAIL = re.compile(
    r"@(example\.(com|org|net)|users\.noreply\.github\.com|anthropic\.com)$|^(noreply|no-reply)@",
    re.I,
)
RULES: list[tuple[str, re.Pattern[str]]] = [
    ("private key", re.compile(
        r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File[-]"
    )),
    ("Fernet token", re.compile(r"\bgAAAAA[A-Za-z0-9_-]{50,}")),
    ("GitHub token", re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})")),
    ("AWS key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("API token", re.compile(
        r"\b(?:xox[abpr]-[A-Za-z0-9-]{10,}|[sr]k_live_[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_-]{30,}|"
        r"npm_[A-Za-z0-9]{36}|pypi-AgE[A-Za-z0-9_-]{50,}|ya29\.[A-Za-z0-9_-]{20,}|"
        r"\d{8,10}:AA[A-Za-z0-9_-]{33})"
    )),
    ("webhook URL", re.compile(
        r"hooks\.slack\.com/services/T[A-Za-z0-9]+/|discord(?:app)?\.com/api/webhooks/\d+/"
    )),
    ("JWT", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")),
    ("home path", re.compile(
        r"/Users/(?!Shared\b)[A-Za-z0-9._-]+|/home/[a-z][a-z0-9_-]*(?:/|\b)|"
        r"\b[A-Za-z]:\\Users\\[^\\\s]+|Mobile\ Documents/"
    )),
]  # fmt: skip
# files that hold secrets by their nature: never published, whatever .gitignore says
SECRET_FILES = [
    "*.key", "*.pem", "*.p12", "*.pfx", "*.jks", "*.keystore", "*.mobileprovision",
    "*.enc.json", "master.key", "kamery-dane*", "id_rsa*", "id_ed25519*", "author.pass",
    ".env", ".env.*", "local.mk", "*.backup", "configFileExport*", "*.kdbx", "*.ovpn",
    ".netrc", "_netrc", ".npmrc", ".pypirc", ".git-credentials", "*.p8", ".htpasswd",
]  # fmt: skip
EMAIL = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
SENSITIVE_KEY = re.compile(
    r"pass|secret|token|key|user|login|account|mail|phone|serial|session|feature|host|url|ip\b|"
    r"address|mac\b|ssid|code|auth|cookie|bearer|credential|pin\b|webhook|topic",
    re.I,
)
# keys whose values are secrets even when short (a PIN, a short password)
SECRET_KEY = re.compile(r"pass|secret|token|auth|cookie|bearer|credential|pin\b", re.I)
GENERIC = {
    "homebridge-ui", "hikconnect", "control", "samsung-tv", "Domofon", "0.0.0.0",  # noqa: S104
    "admin", "root", "user", "guest", "true", "false", "null", "none",
}  # fmt: skip
# settings that hold program options, not anything about the owner
NOT_PRIVATE_KEYS = {"encoder", "extraEncoderArgs", "ffmpegPath", "docker", "subnet"}
# paths inside the containers, the same in every installation
CONTAINER_PATHS = ("/data", "/opt", "/tmp")  # noqa: S108
# test fixtures: reserved or example domains
FAKE_EMAIL_DOMAIN = re.compile(
    r"\.(home|internal|local|lan|test|invalid|example)$|^host\.com$", re.I
)
# URL user-info (https://user:password@host), not an address
USERINFO_BEFORE = re.compile(r"//[^\s/@:]+:$")
IPV4 = re.compile(r"(?<![0-9.])(\d{1,3}(?:\.\d{1,3}){3})(?![0-9])")
# scheme://user:password@host (also a bracketed IPv6 host)
URL_CREDENTIALS = re.compile(
    r"\b[a-z][a-z0-9+.-]*://[^\s/@:'\"`]+:([^\s/@'\"`]*)@"
    r"(\[[0-9A-Fa-f:.%]+\]|[^\s/:?#'\"<>`)\],\[]+)",
    re.I,
)
# a whole password that is a placeholder in an example: ${PASS}, {password}, <hasło>, ***
PLACEHOLDER = re.compile(r"\$\{?\w+\}?|\{[^}]*\}|<[^>]*>|\*+|x+|\.\.\.|…")
# the user-info part of a URL, as the hub reads it (up to the last @ before the path)
URL_USERINFO = re.compile(r"^[a-z][a-z0-9+.-]*://([^/?#]*)@", re.I)
# spaces (also no-break and other Unicode spaces), a BOM and C0 control characters
# around a URL, as the hub's trim() and URL parsers drop them
URL_EDGES = re.compile(r"^[\s\x00-\x20\ufeff]+|[\s\x00-\x20\ufeff]+$")
HOOK_SEGMENTS = {"webhook", "webhooks", "hook", "hooks"}
JOINED_HOOK = re.compile(r"(?:web)?hooks?/", re.I)  # '<hook segment>/<id>' values
USER_KEY = re.compile(r"user(name)?|login", re.I)
PASSWORD_KEY = re.compile(r"pass(word)?|pwd", re.I)
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1", "[::1]"}
# keys inside a URL's query whose values are secrets whatever their shape
SECRET_QUERY_KEY = re.compile(r"pass|pwd|secret|token|key|auth|sig|code|pin\b", re.I)
AUTH_SCHEME = re.compile(r"^(basic|bearer|digest|token)\s+", re.I)
NOREPLY = re.compile(r"^(?:\d+\+)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))@users\.noreply\.github\.com$")
HOOK_MARK = "installed by build/public_export.py"
TAGGER_FORMAT = "--format=%(objecttype)%1f%(taggername)%1f%(taggeremail)"


def git_files() -> list[str]:
    out = subprocess.run(  # noqa: S603 - fixed tool
        ["git", "ls-files", "-co", "--exclude-standard", "-z"],  # noqa: S607
        cwd=ROOT,
        check=True,
        capture_output=True,
    ).stdout
    return sorted(
        {
            p
            for p in out.decode().split("\0")
            if p and ((ROOT / p).is_symlink() or (ROOT / p).is_file())
        }
    )


def excluded(path: str, patterns: list[str]) -> bool:
    return any(
        fnmatch.fnmatch(path, pattern) or path.startswith(pattern.rstrip("*").rstrip("/") + "/")
        for pattern in patterns
    )


def looks_generated(value: str) -> bool:
    """A token or id rather than a word: letters and digits mixed, or long."""

    return len(value) >= 20 or (
        len(value) >= 8 and bool(re.search(r"[A-Za-z]", value)) and bool(re.search(r"\d", value))
    )


def private_values(files: list[Path]) -> list[tuple[str, str]]:
    """(where, value) for the sensitive values of the owner's real config files, each
    also in its URL-encoded, URL-decoded and JSON-escaped forms; for URLs also the
    user, the password, path segments and query values on their own."""

    found: list[tuple[str, str]] = []
    for file in files:
        found += document_values(load_json(file.expanduser().read_bytes()), file.name)
    return found


def load_json(data: bytes) -> object:
    """JSON as the hub reads it: a byte-order mark and // or /* */ comments allowed."""

    text = data.decode("utf-8-sig")
    out: list[str] = []
    i, n = 0, len(text)
    while i < n:
        if text[i] == '"':
            j = i + 1
            while j < n and text[j] != '"':
                j += 2 if text[j] == "\\" else 1
            out.append(text[i : j + 1])
            i = j + 1
        elif text.startswith("//", i):
            while i < n and text[i] != "\n":
                i += 1
        elif text.startswith("/*", i):
            end = text.find("*/", i + 2)
            i = n if end < 0 else end + 2
        else:
            out.append(text[i])
            i += 1
    return json.loads("".join(out))


def store_values(path: Path) -> list[tuple[str, str]]:
    """The kamery app's encrypted store: a kamery-dane bundle, or a folder with
    bundles and/or the data files themselves (master.key, *.enc.json). Every
    *Encrypted value is decrypted in memory and checked under its plain name, with
    everything else in those files."""

    path = path.expanduser()
    if not path.is_dir():
        members: dict[str, bytes] = {}
        with tarfile.open(path) as bundle:
            for info in bundle.getmembers():
                name = info.name.removeprefix("./")
                if info.isfile() and (name == "master.key" or name.endswith(".json")):
                    handle = bundle.extractfile(info)
                    members[name] = handle.read() if handle else b""
        return _store_members(path, members)
    found: list[tuple[str, str]] = []
    bundles = sorted(path.glob("kamery-dane*.tar"))
    for bundle_path in bundles:
        found += store_values(bundle_path)
    if any(path.glob("*.enc.json")):
        found += _store_members(
            path,
            {
                item.name: item.read_bytes()
                for item in path.iterdir()
                if item.is_file() and (item.name == "master.key" or item.name.endswith(".json"))
            },
        )
    elif not bundles:
        raise ValueError(f"{path}: no kamery-dane*.tar bundle and no *.enc.json file")
    return found


def _store_members(path: Path, members: dict[str, bytes]) -> list[tuple[str, str]]:
    from cryptography.fernet import Fernet, InvalidToken

    encrypted = any(name.endswith(".enc.json") for name in members)
    key = members.pop("master.key", None)
    if encrypted and key is None:
        raise ValueError(f"{path}: no master.key")
    if not encrypted and not any(name.rsplit("/", 1)[-1] == "config.json" for name in members):
        raise ValueError(f"{path}: no *.enc.json and no config.json (is this a kamery store?)")
    # a bundle with only the Domofon hub's files has no encrypted store
    fernet = Fernet(key.strip()) if key is not None else None

    def decrypted(node: object, name: str) -> object:
        if isinstance(node, dict):
            out: dict[str, object] = {}
            for key, value in node.items():
                if key.endswith("Encrypted") and isinstance(value, str):
                    if fernet is None:
                        raise ValueError(f"{path}: {name}: {key} without master.key")
                    try:
                        out[key.removesuffix("Encrypted")] = fernet.decrypt(value).decode()
                    except (InvalidToken, UnicodeError, ValueError) as exc:
                        raise ValueError(f"{path}: {name}: {key} does not decrypt") from exc
                else:
                    out[key] = decrypted(value, name)
            return out
        if isinstance(node, list):
            return [decrypted(value, name) for value in node]
        return node

    found: list[tuple[str, str]] = []
    for name, data in sorted(members.items()):
        try:
            document = load_json(data)
        except (ValueError, UnicodeError) as exc:
            raise ValueError(f"{path}: {name}: {exc}") from exc
        found += document_values(decrypted(document, name), name)
    return found


def document_values(document: object, source: str) -> list[tuple[str, str]]:
    found: list[tuple[str, str]] = []

    def add(where: str, value: str, short_ok: bool = False) -> None:
        if value in GENERIC or len(value) < (4 if short_ok else 6):
            return
        escaped = json.dumps(value)[1:-1]
        forms = {
            value,
            urllib.parse.quote(value, safe=""),
            urllib.parse.unquote(value),
            escaped,
            re.sub(r"\\u[0-9a-f]{4}", lambda m: m.group(0).upper().replace("\\U", "\\u"), escaped),
            unicodedata.normalize("NFC", value),
            unicodedata.normalize("NFD", value),
        }
        for form in forms:
            if len(form) >= (4 if short_ok else 6):
                found.append((where, form))

    def add_secret(where: str, value: str) -> None:
        add(where, value, short_ok=True)
        digest = hashlib.md5(value.encode()).hexdigest()  # noqa: S324 - how the hub stores some
        found.extend([(f"{where} (MD5)", digest), (f"{where} (MD5)", digest.upper())])
        bare = AUTH_SCHEME.sub("", value)
        if bare != value:
            add(f"{where} (without the scheme)", bare, short_ok=True)
            if value.lower().startswith("basic"):
                try:
                    pair = base64.b64decode(bare, validate=True).decode()
                except (binascii.Error, UnicodeError):
                    pair = ""
                user, _, password = pair.partition(":")
                add(f"{where} (Basic user)", user)
                add(f"{where} (Basic password)", password, short_ok=True)

    def add_basic(where: str, user: str, password: str) -> None:
        # the Authorization header a client builds from these credentials
        for pair in {f"{user}:{password}", f"{unquote(user)}:{unquote(password)}"}:
            add(f"{where} (Basic)", base64.b64encode(pair.encode()).decode(), short_ok=True)

    def add_url_parts(where: str, value: str) -> None:
        # the user and password as the hub reads them (up to the last @ before the
        # path), also where urlsplit gives up (e.g. a [ in the password)
        # (leading and trailing spaces and control characters are dropped, as the hub
        # and URL parsers do)
        value = URL_EDGES.sub("", value)
        userinfo = URL_USERINFO.match(value)
        if userinfo:
            user, colon, password = userinfo.group(1).partition(":")
            if user:
                add(f"{where} (URL user)", user)
            if colon and password:
                add_secret(f"{where} (URL password)", password)
                add_basic(where, user, password)
        try:
            parts = urllib.parse.urlsplit(value)
        except ValueError:
            if not userinfo:
                return
            # the rest of the URL without the user and password that tripped urlsplit
            scheme = value.split("://", 1)[0]
            try:
                parts = urllib.parse.urlsplit(f"{scheme}://{value[userinfo.end() :]}")
            except ValueError:
                return
        if not (parts.scheme and parts.netloc):
            return
        if parts.username:  # what urlsplit reads, as a second opinion
            add(f"{where} (URL user)", parts.username)
        if parts.username and parts.password:
            add_secret(f"{where} (URL password)", parts.password)
            add_basic(where, parts.username, parts.password)
        # stream paths are the vendor's (cam/realmonitor, Streaming/Channels/101); only
        # parts that look generated (a key) and webhook ids are the owner's
        segments = parts.path.split("/")
        for index, segment in enumerate(segments):
            plain = unquote(segment)
            if looks_generated(plain):
                add(f"{where} (URL path)", plain)
            elif plain and index and segments[index - 1].lower() in HOOK_SEGMENTS:
                # a webhook id that is a plain word: only together with its prefix
                # ('webhook/<id>'), since the word alone is common in the code
                add(f"{where} (URL path)", f"{unquote(segments[index - 1])}/{plain}")
        # each value as written, percent-decoded and with + as a space
        for piece in parts.query.split("&"):
            raw_key, _, raw = piece.partition("=")
            forms = {raw, unquote(raw), urllib.parse.unquote_plus(raw)} - {""}
            if SECRET_QUERY_KEY.search(urllib.parse.unquote_plus(raw_key)):
                for form in forms:
                    add_secret(f"{where} (URL query {raw_key})", form)
            elif any(looks_generated(form) for form in forms):
                for form in forms:
                    add(f"{where} (URL query)", form)

    def walk(node: object, path: str, source: str) -> None:
        leaf = re.sub(r"\[\d+\]$", "", path).rsplit(".", 1)[-1]
        where = f"{source}:{path}"
        if isinstance(node, dict):
            user = next((v for k, v in node.items() if USER_KEY.fullmatch(k)), None)
            password = next((v for k, v in node.items() if PASSWORD_KEY.fullmatch(k)), None)
            if isinstance(user, str) and isinstance(password, str) and user and password:
                add_basic(where, user, password)
            for key, value in node.items():
                walk(value, f"{path}.{key}", source)
        elif isinstance(node, list):
            for index, value in enumerate(node):
                walk(value, f"{path}[{index}]", source)
        elif isinstance(node, bool) or leaf in NOT_PRIVATE_KEYS:
            return
        elif isinstance(node, int) and SECRET_KEY.search(leaf) and node >= 1000:
            add(where, str(node), short_ok=True)  # a PIN or door code stored as a number
        elif isinstance(node, int) and node >= 100_000 and SENSITIVE_KEY.search(leaf):
            add(where, str(node))  # an account or serial stored as a number
        elif isinstance(node, str):
            if SECRET_KEY.search(leaf):
                add_secret(where, node)
                add_url_parts(where, node)
                return
            if is_local_service(node):
                return  # a local service's address, the same everywhere
            if leaf.lower().endswith("path") and node.startswith("/"):
                # a stream path on a camera: the vendor's, except generated parts
                add_url_parts(where, "rtsp://camera" + node)
                return
            plain = not re.search(r"[?#@]", node)  # no query, fragment or user-info
            if plain and node.startswith(CONTAINER_PATHS):
                return
            if re.search(r"[@:/]|\d{3}", node) or SENSITIVE_KEY.search(leaf):
                add(where, node)
                add_url_parts(where, node)

    walk(document, "", source)
    return found


def is_local_service(value: str) -> bool:
    """scheme://localhost[:port][/] with nothing else (any scheme: http, mqtt, ws)."""

    try:
        parts = urllib.parse.urlsplit(value)
        hostname = parts.hostname
    except ValueError:
        return False
    return bool(
        parts.scheme
        and hostname in {"localhost", "127.0.0.1", "::1"}
        and not (parts.username or parts.password or parts.query or parts.fragment)
        and parts.path in ("", "/")
    )


def public_host(host: str) -> bool:
    """A host a real credential would be for: a global address or a real domain
    (not localhost, a placeholder word, or an example/test/reserved name)."""

    host = host.strip("[]").rstrip(".").lower()
    try:
        return ipaddress.ip_address(host).is_global
    except ValueError:
        pass
    if host in LOCAL_HOSTS or "." not in host or not re.fullmatch(r"[a-z0-9.-]+", host):
        return False
    if re.search(r"(^|\.)example\.(com|org|net)$", host) or FAKE_EMAIL_DOMAIN.search(host):
        return False
    return bool(re.search(r"\.[a-z]{2,}$", host))


def drop_allowed(secrets: list[tuple[str, str]], allow_file: Path) -> list[tuple[str, str]]:
    """Leave out the values whose SHA-256 is listed in the owner's private file."""

    allowed = set()
    lines = allow_file.expanduser().read_text(encoding="utf-8").splitlines()
    for number, line in enumerate(lines, 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        # also the line shasum prints ("HASH  -")
        digest = line.split()[0].lower().removeprefix("sha256:")
        if not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise ValueError(f"{allow_file}:{number}: not a SHA-256 hash")
        allowed.add(digest)
    return [(w, v) for w, v in secrets if hashlib.sha256(v.encode()).hexdigest() not in allowed]


def parse_subnet(value: str) -> ipaddress.IPv4Network:
    """10.0.0. / 10.0.0 / 10.0.0.0/24 (spaces around it are ignored). Four numbers
    without a mask are refused: 10.0.0.0 would mean that one address only."""

    text = value.strip()
    if "/" not in text:
        octets = [o for o in text.rstrip(".").split(".") if o != ""]
        if len(octets) == 4:
            raise ValueError(
                f"{value!r} is one address; write the network as "
                f"{'.'.join(octets[:3])}. or {'.'.join(octets[:3])}.0/24"
            )
        if not 1 <= len(octets) <= 3 or not all(o.isdigit() for o in octets):
            raise ValueError(f"not a network prefix: {value!r}")
        text = ".".join(octets + ["0"] * (4 - len(octets))) + f"/{8 * len(octets)}"
    network = ipaddress.ip_network(text, strict=False)
    if not isinstance(network, ipaddress.IPv4Network) or not 8 <= network.prefixlen <= 30:
        raise ValueError(f"not a home network (a /8 to /30): {value!r}")
    return network


def _matcher(value: str) -> re.Pattern[str]:
    # short values only as a whole word, so a 4-digit PIN does not match inside a number
    escaped = re.escape(value)
    if len(value) < 8:
        return re.compile(rf"(?<![A-Za-z0-9]){escaped}(?![A-Za-z0-9])")
    if JOINED_HOOK.match(value):  # a webhook id that is a word: not inside a longer id
        return re.compile(rf"{escaped}(?![A-Za-z0-9_-])")
    return re.compile(escaped)


def scan(
    paths: list[str],
    secrets: list[tuple[str, str]],
    subnet: ipaddress.IPv4Network | None = None,
) -> Iterator[str]:
    prefix = None
    if subnet is not None and subnet.prefixlen % 8 == 0:
        # also the bare prefix ("10.0.0." in a sentence or "10.0.0.x" in an example)
        octets = str(subnet.network_address).split(".")[: subnet.prefixlen // 8]
        prefix = re.compile(r"(?<![0-9.])" + re.escape(".".join(octets) + "."))
    matchers = [(where, _matcher(value)) for where, value in secrets]

    def check(where: str, line: str) -> Iterator[str]:
        for label, rule in RULES:
            if rule.search(line):
                yield f"{where}: {label}"
        if subnet is not None and (
            (prefix is not None and prefix.search(line))
            or any(_in(address, subnet) for address in IPV4.findall(line))
        ):
            yield f"{where}: home network address"
        for match in EMAIL.finditer(line):
            domain = match.group(0).rsplit("@", 1)[1]
            userinfo = bool(USERINFO_BEFORE.search(line[: match.start()]))
            if not (
                ALLOWED_EMAIL.search(match.group(0)) or FAKE_EMAIL_DOMAIN.search(domain) or userinfo
            ):
                yield f"{where}: e-mail address {match.group(0)[:2]}***"
        for match in URL_CREDENTIALS.finditer(line):
            password, host = match.group(1), match.group(2)
            if public_host(host) and len(password) >= 4 and not PLACEHOLDER.fullmatch(password):
                yield f"{where}: user and password in a URL for {host}"
        # also decoded: a value percent-encoded another way than in the config
        decoded = urllib.parse.unquote(line) if "%" in line else line
        reported = set()
        for source, matcher in matchers:
            if source not in reported and (matcher.search(line) or matcher.search(decoded)):
                reported.add(source)
                yield f"{where}: private value ({source})"

    for rel in paths:
        name = rel.rsplit("/", 1)[-1]
        yield from check(f"{rel} (file name)", rel)
        if (ROOT / rel).is_symlink():
            yield f"{rel}: symbolic link (export the file itself, if it may be public)"
            continue
        example = name.endswith((".example", ".sample", ".template"))
        if not example and any(fnmatch.fnmatch(name, pattern) for pattern in SECRET_FILES):
            yield f"{rel}: a file of a kind that holds secrets"
            continue
        data = (ROOT / rel).read_bytes()
        if b"\0" in data:
            yield f"{rel}: binary file (publish binaries deliberately, not by export)"
            continue
        text = data.decode("utf-8", errors="replace")
        for number, line in enumerate(text.splitlines(), 1):
            yield from check(f"{rel}:{number}", line)


def _in(address: str, network: ipaddress.IPv4Network) -> bool:
    try:
        return ipaddress.IPv4Address(address) in network
    except ValueError:
        return False


def _git(target: Path, *args: str) -> str:
    return subprocess.run(  # noqa: S603 - fixed tool
        ["git", "-C", str(target), *args],  # noqa: S607
        check=True,
        capture_output=True,
        text=True,
    ).stdout


def identity_problems(target: Path) -> list[str]:
    """Commits there, and the identity the next ones get, must name only a GitHub
    login and that login's noreply address (or GitHub itself, for web edits)."""

    problems = []

    def check(name: str, mail: str, what: str) -> None:
        if name == "GitHub" and mail == "noreply@github.com":
            return
        login = NOREPLY.match(mail)
        if not login or login.group(1) != name:
            problems.append(f"{what}: {name} <{mail[:2]}***>")

    try:
        name = _git(target, "config", "user.name").strip()
        mail = _git(target, "config", "user.email").strip()
    except subprocess.CalledProcessError:
        name = mail = ""
    check(name, mail, "git config user.name / user.email")
    try:
        log = _git(target, "log", "--all", "--format=%an%x1f%ae%x1f%cn%x1f%ce")
    except subprocess.CalledProcessError:
        log = ""  # no commits yet
    for line in sorted(set(log.splitlines())):
        author, author_mail, committer, committer_mail = line.split("\x1f")
        check(author, author_mail, "commit author")
        check(committer, committer_mail, "commit committer")
    # annotated tags carry a tagger of their own
    tags = _git(target, "for-each-ref", "refs/tags", TAGGER_FORMAT)
    for line in sorted(set(tags.splitlines())):
        kind, tagger, tagger_mail = line.split("\x1f")
        if kind == "tag":
            check(tagger, tagger_mail.strip("<>"), "tag")
    return problems


def install_hook(target: Path) -> str | None:
    """The pre-push hook that runs --check-identities; the problem, or None. A hook
    of the owner's own, or a hooks folder shared with other repositories
    (core.hooksPath), is left alone, and then the check must already be in it."""

    command = (
        f'python3 "{Path(__file__).resolve()}" --check-identities '
        '"$(git rev-parse --show-toplevel)"'
    )
    hooks = Path(_git(target, "rev-parse", "--git-path", "hooks").strip())
    hook = (hooks if hooks.is_absolute() else target / hooks) / "pre-push"
    text = hook.read_text(encoding="utf-8", errors="replace") if hook.exists() else ""
    try:
        shared = bool(_git(target, "config", "core.hooksPath").strip())
    except subprocess.CalledProcessError:
        shared = False
    if (shared or (text and HOOK_MARK not in text)) and "--check-identities" not in text:
        return (
            f"{hook} is not this script's{' (core.hooksPath)' if shared else ''}: add this "
            f"line to it, then export again:\n    {command} || exit 1"
        )
    if shared or (text and HOOK_MARK not in text):
        return None  # the owner's hook already runs the check
    script = (
        "#!/bin/sh\n"
        f"# {HOOK_MARK}: refuse commits that name anyone but the GitHub login\n"
        f"exec {command}\n"
    )
    hook.parent.mkdir(parents=True, exist_ok=True)
    hook.write_text(script, encoding="utf-8")
    hook.chmod(0o755)
    return None


def target_files(target: Path, *which: str) -> list[str]:
    """git ls-files in the public working copy: -c tracked, -o --exclude-standard
    untracked and not ignored (ignored ones, .venv or dist/, are the owner's)."""

    out = subprocess.run(  # noqa: S603 - fixed tool
        ["git", "-C", str(target), "ls-files", *which, "-z"],  # noqa: S607
        check=True,
        capture_output=True,
    ).stdout
    return [p for p in out.decode().split("\0") if p]


def exists_exactly(target: Path, rel: str) -> bool:
    """On disk under exactly this spelling (macOS file systems ignore case)."""

    parent = target
    for part in rel.split("/"):
        try:
            if part not in os.listdir(parent):
                return False
        except (FileNotFoundError, NotADirectoryError):
            return False
        parent = parent / part
    return True


def _remove(target: Path, path: Path) -> None:
    path.unlink()
    parent = path.parent
    while parent != target and parent.is_dir() and not any(parent.iterdir()):
        parent.rmdir()
        parent = parent.parent


def mirror(paths: list[str], target: Path) -> tuple[int, list[str], list[str]]:
    """Make target hold exactly these files: (copied, removed, problems).

    PUBLIC_DIR is a mirror: changed files are overwritten, and committed files that
    are no longer exported are deleted (git can bring them back). Nothing that git
    does not hold is deleted: an untracked file that would be committed is reported
    instead, whichever .gitignore used to keep it out. Deleting first lets a name
    whose case changed, or a file that became a folder (or the reverse), be
    replaced cleanly."""

    wanted = set(paths)
    problems: list[str] = []
    copied = 0

    def copy(rel: str) -> None:
        nonlocal copied
        source, destination = ROOT / rel, target / rel
        if destination.is_dir() and not destination.is_symlink():
            if any(destination.iterdir()):
                problems.append(f"{rel}: a folder with other files is in the way")
                return
            destination.rmdir()
        try:
            destination.parent.mkdir(parents=True, exist_ok=True)
        except (FileExistsError, NotADirectoryError):
            problems.append(f"{rel}: a file is in the way of its folder")
            return
        if not destination.exists() or destination.read_bytes() != source.read_bytes():
            shutil.copy2(source, destination)
            copied += 1
        elif (destination.stat().st_mode & 0o111) != (source.stat().st_mode & 0o111):
            shutil.copymode(source, destination)
            copied += 1

    def stale(rel: str) -> bool:
        path = target / rel
        return rel not in wanted and exists_exactly(target, rel) and not path.is_dir()

    removed = []
    for rel in target_files(target, "-c"):
        if stale(rel):
            _remove(target, target / rel)
            removed.append(rel)
    for rel in paths:
        copy(rel)
    for rel in target_files(target, "-o", "--exclude-standard"):
        if stale(rel):
            problems.append(
                f"{rel}: not exported, yet it would be committed (move it out of the "
                "public copy, or let the export include it)"
            )
    return copied, removed, problems


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("public_dir", type=Path)
    parser.add_argument("--private-json", type=Path, action="append", default=[])
    parser.add_argument("--private-subnet", help="home network: 10.0.0. or 10.0.0.0/24")
    parser.add_argument("--private-store", type=Path, action="append", default=[])
    parser.add_argument("--private-allow", type=Path, help="SHA-256 hashes of allowed values")
    parser.add_argument("--no-private-scan", action="store_true")
    parser.add_argument("--dry-run", action="store_true", help="scan and list, copy nothing")
    parser.add_argument("--check-identities", action="store_true")
    args = parser.parse_args()
    target: Path = args.public_dir.expanduser().resolve()
    if args.check_identities:
        problems = identity_problems(target)
        for problem in problems:
            print("  " + problem, file=sys.stderr)
        if problems:
            print(
                "public commits must name only the GitHub login and its noreply address "
                "(git config user.name LOGIN; user.email ID+LOGIN@users.noreply.github.com)",
                file=sys.stderr,
            )
        return 1 if problems else 0
    if target == ROOT or ROOT in target.parents:
        print("PUBLIC_DIR must be outside this repository", file=sys.stderr)
        return 2
    if not args.no_private_scan and not (args.private_json and args.private_subnet):
        if not args.dry_run:
            print(
                "give --private-json (the real configuration files) and --private-subnet "
                "(the home network), or --no-private-scan",
                file=sys.stderr,
            )
            return 2
        print("warning: private values and home addresses are not checked", file=sys.stderr)
    try:
        subnet = parse_subnet(args.private_subnet) if args.private_subnet else None
    except ValueError as exc:
        print(f"--private-subnet: {exc}", file=sys.stderr)
        return 2
    patterns = [
        line.strip()
        for line in EXCLUDE_FILE.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.startswith("#")
    ]
    paths = [p for p in git_files() if not excluded(p, patterns)]
    try:
        secrets = private_values(args.private_json)
        for store in args.private_store:
            secrets += store_values(store)
        if args.private_allow:
            secrets = drop_allowed(secrets, args.private_allow)
    except (OSError, ValueError, tarfile.TarError) as exc:
        print(f"private files: {exc}", file=sys.stderr)
        return 2
    problems = list(scan(paths, secrets, subnet))
    if problems:
        print("export stopped, these files must not be published as they are:", file=sys.stderr)
        for problem in problems:
            print("  " + problem, file=sys.stderr)
        return 1
    print(f"{len(paths)} files passed the scan")
    if args.dry_run:
        for path in paths:
            print("  " + path)
        return 0
    if not (target / ".git").is_dir():
        print(f"{target} is not a git working copy (git init or clone it first)", file=sys.stderr)
        return 2
    identities = identity_problems(target)
    if identities:
        print(f"{target}: fix the identity first:", file=sys.stderr)
        for problem in identities:
            print("  " + problem, file=sys.stderr)
        return 1
    hook_problem = install_hook(target)
    if hook_problem:
        print(hook_problem, file=sys.stderr)
        return 1
    copied, removed, trouble = mirror(paths, target)
    print(f"{target}: {copied} file(s) copied or updated, {len(removed)} removed")
    for rel in removed:
        print(f"  removed {rel}")
    if trouble:
        for problem in trouble:
            print("  " + problem, file=sys.stderr)
        return 1
    print("review, commit, tag")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
