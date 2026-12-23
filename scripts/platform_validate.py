#!/usr/bin/env python3
"""Offline validator used only when the Portal contract/tooling is unavailable.

It deliberately does not claim official Portal compatibility. When a real contract
is present, set PORTALCTL_VALIDATE_COMMAND to the platform-owned validation command.
"""

from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
PLATFORM = ROOT / "platform"
SERVICE_ID = "imou-camera-viewer"
VERSION = "0.5.0"
REQUIRED_PLATFORM_FILES = (
    "manifest.yaml",
    "compose.yaml",
    "config.schema.json",
    "config.defaults.json",
    "icon.svg",
    "release-notes.md",
)


class Report:
    def __init__(self) -> None:
        self.errors: list[str] = []
        self.warnings: list[str] = []

    def error(self, message: str) -> None:
        self.errors.append(message)

    def warn(self, message: str) -> None:
        self.warnings.append(message)


def load_json(path: Path, report: Report) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        report.error(f"Nie mozna odczytac poprawnego JSON {path.relative_to(ROOT)}: {exc}")
        return None


def fallback_validate_value(name: str, value: Any, rule: dict[str, Any], report: Report) -> None:
    expected = rule.get("type")
    type_results = {
        "string": isinstance(value, str),
        "boolean": isinstance(value, bool),
        "array": isinstance(value, list),
        "integer": isinstance(value, int) and not isinstance(value, bool),
        "number": isinstance(value, (int, float)) and not isinstance(value, bool),
    }
    valid_type = type_results.get(expected, True) if isinstance(expected, str) else True
    if not valid_type:
        report.error(f"Domyslna wartosc {name} ma niepoprawny typ (oczekiwano {expected}).")
        return
    if "enum" in rule and value not in rule["enum"]:
        report.error(f"Domyslna wartosc {name} nie nalezy do enum.")
    if "const" in rule and value != rule["const"]:
        report.error(f"Domyslna wartosc {name} nie jest rowna const.")
    if isinstance(value, str) and rule.get("pattern") and not re.search(rule["pattern"], value):
        report.error(f"Domyslna wartosc {name} nie pasuje do pattern.")
    if isinstance(value, list):
        if len(value) < rule.get("minItems", 0) or len(value) > rule.get("maxItems", 10**9):
            report.error(f"Domyslna lista {name} ma niepoprawna liczbe elementow.")
        item_rule = rule.get("items", {})
        for item in value:
            fallback_validate_value(f"{name}[]", item, item_rule, report)


def validate_config(report: Report) -> None:
    schema = load_json(PLATFORM / "config.schema.json", report)
    defaults = load_json(PLATFORM / "config.defaults.json", report)
    if not isinstance(schema, dict) or not isinstance(defaults, dict):
        return
    properties = schema.get("properties", {})
    if not isinstance(properties, dict):
        report.error("config.schema.json nie zawiera mapy properties.")
        return
    unknown = sorted(set(defaults) - set(properties))
    if unknown:
        report.error(f"Domyslne klucze bez schematu: {', '.join(unknown)}")
    missing = sorted(set(schema.get("required", [])) - set(defaults))
    if missing:
        report.error(f"Brak wymaganych wartosci domyslnych: {', '.join(missing)}")
    required_extensions = (
        "description",
        "x-secret",
        "x-sensitive",
        "x-restart-required",
        "x-group",
        "x-order",
        "x-help",
    )
    for name, rule in properties.items():
        absent = [key for key in required_extensions if key not in rule]
        if absent:
            report.error(f"{name}: brak metadanych {', '.join(absent)}")
        if "default" not in rule:
            report.error(f"{name}: brak wartosci default.")
        if name in defaults:
            fallback_validate_value(name, defaults[name], rule, report)
    try:
        import jsonschema  # type: ignore

        jsonschema.Draft202012Validator.check_schema(schema)
        jsonschema.validate(defaults, schema)
    except ModuleNotFoundError:
        report.warn(
            "Pakiet jsonschema niedostepny; wykonano ograniczona walidacje typow i wzorcow."
        )
    except Exception as exc:  # jsonschema exposes several exception subclasses
        report.error(f"Walidacja JSON Schema nie powiodla sie: {exc}")


def validate_manifest(report: Report) -> None:
    path = PLATFORM / "manifest.yaml"
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        report.error(f"Nie mozna odczytac manifestu: {exc}")
        return
    checks = {
        r"(?m)^apiVersion:\s*portal\.platform/v1\s*$": "apiVersion portal.platform/v1",
        rf"(?m)^\s{{2}}id:\s*{re.escape(SERVICE_ID)}\s*$": f"metadata.id {SERVICE_ID}",
        rf"(?m)^\s{{2}}version:\s*{re.escape(VERSION)}\s*$": f"metadata.version {VERSION}",
        r"(?m)^\s{4}spdx:\s*LicenseRef-Proprietary\s*$": "metadata.license.spdx",
        r"(?m)^distribution:\s*$": "distribution",
        r"(?m)^\s{2}type:\s*offline\s*$": "distribution.type offline",
        r"(?m)^\s{4}livePath:\s*/platform/health/live\s*$": "runtime health livePath",
        r"(?m)^\s{4}readyPath:\s*/platform/health/ready\s*$": "runtime health readyPath",
        r"(?m)^\s{4}basePath:\s*/services/imou-camera-viewer/\s*$": "UI BASE_PATH",
        r"(?m)^\s{2}manualApprovalRequired:\s*true\s*$": "update manual approval",
        r"(?m)^\s{2}migration:\s*$": "update migration policy",
    }
    for pattern, label in checks.items():
        if not re.search(pattern, text):
            report.error(f"Manifest: brak lub zla wartosc {label}.")
    for permission in ("read", "execute", "manage", "admin"):
        if f"{SERVICE_ID}.{permission}" not in text:
            report.error(f"Manifest: brak uprawnienia {SERVICE_ID}.{permission}.")
    for archive in (
        "images/imou-camera-viewer-0.5.0.oci.tar",
        "images/mediamtx-1.20.0.oci.tar",
    ):
        if archive not in text:
            report.error(f"Manifest: brak archiwum dystrybucji {archive}.")


def validate_compose_text(path: Path, managed: bool, report: Report) -> None:
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        report.error(f"Nie mozna odczytac {path.relative_to(ROOT)}: {exc}")
        return
    lowered = text.lower()
    forbidden = {
        "docker.sock": "Docker socket",
        "privileged: true": "privileged",
        "network_mode: host": "host network",
    }
    for needle, label in forbidden.items():
        if needle in lowered:
            report.error(f"{path.relative_to(ROOT)} zawiera zabronione {label}.")
    for match in re.finditer(r"(?m)^\s*image:\s*([^\s#]+)", text):
        image = match.group(1).strip('"\'')
        final_component = image.rsplit("/", 1)[-1]
        if image.endswith(":latest") or (":" not in final_component and "@sha256:" not in image):
            report.error(f"{path.relative_to(ROOT)}: obraz bez przypietej wersji: {image}")
    if managed and re.search(r"(?m)^\s+ports:\s*$", text):
        report.error("platform/compose.yaml nie moze publikowac ports.")
    if managed and re.search(r"(?m)^\s*-\s*(?:\.{1,2}/|/[^:\n]+):/[^\n]+$", text):
        report.error("platform/compose.yaml zawiera arbitralny bind mount.")
    if managed and re.search(r"(?m)^(?:configs|secrets):\s*$", text):
        report.error("platform/compose.yaml nie moze wstrzykiwac top-level configs/secrets.")
    if managed and re.search(r"(?m)^\s{4}(?:configs|secrets|env_file):\s*$", text):
        report.error(
            "platform/compose.yaml nie moze montowac configs/secrets/env_file w usludze."
        )
    if managed:
        required_environment = {
            "JWT_ISSUER: portal-control-api": "issuer JWT Portalu",
            "JWT_AUDIENCE: imou-camera-viewer": "audience JWT uslugi",
            "JWT_JWKS_URL: http://control-api:8000/.well-known/jwks.json": (
                "wewnetrzny JWKS Portalu"
            ),
            (
                "PLATFORM_NOTIFICATIONS_URL: http://control-api:8000/internal/v1/"
                "services/imou-camera-viewer/notifications"
            ): "endpoint powiadomien Portalu",
            "SERVICE_TOKEN_FILE: /run/portal-secrets/notification_credential": (
                "poświadczenie powiadomien wstrzykiwane przez Portal"
            ),
        }
        for marker, label in required_environment.items():
            if marker not in text:
                report.error(f"platform/compose.yaml: brak {label}.")
        # Portal origins are operator-owned and injected by the docker-agent; a
        # hard-coded value breaks the UI as soon as the Portal address changes.
        if re.search(
            r"(?m)^\s+PLATFORM_(?:ORIGIN|PORTAL_ORIGIN|SERVICE_ORIGIN_TEMPLATE|"
            r"INTEGRATION_MODE)\s*:",
            text,
        ):
            report.error(
                "platform/compose.yaml nie moze ustawiac originu Portalu; "
                "wstrzykuje go platforma."
            )
        if not re.search(
            r"(?ms)^networks:\s*.*?^  service:\s*.*?^    internal:\s*true\s*$",
            text,
        ):
            report.error("platform/compose.yaml: brak deklarowanej sieci service internal.")
        if not re.search(
            r"(?ms)^  mediamtx:\s*.*?^    networks:\s*.*?^      - service\s*$",
            text,
        ):
            report.error("platform/compose.yaml: MediaMTX nie dolacza do sieci service.")
    security_markers_present = (
        "cap_drop:" in text
        and "no-new-privileges:true" in lowered
        and "read_only: true" in lowered
    )
    if not security_markers_present:
        report.error(f"{path.relative_to(ROOT)}: brak wymaganych zabezpieczen kontenera.")
    if "imou-camera-viewer-mediamtx:1.20.0" not in text:
        report.error(f"{path.relative_to(ROOT)}: wymagana wersja MediaMTX 1.20.0.")


def validate_compose_parser(path: Path, report: Report) -> None:
    docker = shutil.which("docker")
    if docker:
        result = subprocess.run(  # noqa: S603 - Docker executable resolved from trusted PATH
            [docker, "compose", "-f", str(path), "config", "--quiet"],
            cwd=ROOT,
            text=True,
            capture_output=True,
            check=False,
        )
        if result.returncode:
            report.error(
                f"docker compose odrzucil {path.relative_to(ROOT)}: "
                f"{result.stderr.strip()}"
            )
        return
    try:
        import yaml  # type: ignore

        parsed = yaml.safe_load(path.read_text(encoding="utf-8"))
        if not isinstance(parsed, dict) or not isinstance(parsed.get("services"), dict):
            report.error(f"{path.relative_to(ROOT)} nie zawiera mapy services.")
    except ModuleNotFoundError:
        report.warn(f"Brak Docker Compose/PyYAML; {path.relative_to(ROOT)} sprawdzono tekstowo.")
    except Exception as exc:
        report.error(f"Parser YAML odrzucil {path.relative_to(ROOT)}: {exc}")


def validate_versions(report: Report) -> None:
    expectations = {
        PLATFORM / "manifest.yaml": rf"(?m)^\s{{2}}version:\s*{re.escape(VERSION)}\s*$",
        PLATFORM / "compose.yaml": rf"(?m)^\s*image:\s*imou-camera-viewer:{re.escape(VERSION)}\s*$",
        PLATFORM / "release-notes.md": rf"(?m)^#\s+Imou Camera Viewer {re.escape(VERSION)}\s*$",
        ROOT / "Dockerfile": rf"(?m)^ARG APP_VERSION={re.escape(VERSION)}\s*$",
        ROOT / ".env.example": rf"(?m)^APP_VERSION={re.escape(VERSION)}\s*$",
        ROOT / "Makefile": rf"(?m)^APP_VERSION := {re.escape(VERSION)}\s*$",
        ROOT / "backend" / "app" / "version.py": rf'(?m)^VERSION = "{re.escape(VERSION)}"\s*$',
        ROOT / "frontend" / "src" / "config.ts": rf"['\"]{re.escape(VERSION)}['\"]",
        ROOT / "scripts" / "package_platform.py": rf'(?m)^VERSION = "{re.escape(VERSION)}"\s*$',
        ROOT / "scripts" / "platform_conformance.py": rf'(?m)^VERSION = "{re.escape(VERSION)}"\s*$',
    }
    for path, pattern in expectations.items():
        try:
            text = path.read_text(encoding="utf-8")
        except OSError as exc:
            report.error(f"Nie mozna sprawdzic wersji w {path.relative_to(ROOT)}: {exc}")
            continue
        if not re.search(pattern, text):
            report.error(f"Niespojna wersja w {path.relative_to(ROOT)}; oczekiwano {VERSION}.")
    package_json = ROOT / "frontend/package.json"
    if package_json.exists():
        value = load_json(package_json, report)
        if isinstance(value, dict) and value.get("version") != VERSION:
            report.error(f"frontend/package.json: oczekiwano version={VERSION}.")


def run_platform_validator(report: Report) -> bool:
    contract = ROOT.parent / "portal-platform" / "docs" / "SERVICE_CONTRACT.md"
    schemas = ROOT.parent / "portal-platform" / "schemas"
    command = os.environ.get("PORTALCTL_VALIDATE_COMMAND", "").strip()
    if command:
        # Explicit operator-controlled hook; shell=False and shlex prevent shell expansion.
        result = subprocess.run(  # noqa: S603
            shlex.split(command), cwd=ROOT, check=False
        )
        if result.returncode:
            report.error("Oficjalna komenda walidacji platformy zakonczyla sie bledem.")
        return True
    if not contract.is_file() or not schemas.is_dir():
        report.warn(
            "Brak ../portal-platform/docs/SERVICE_CONTRACT.md lub ../portal-platform/schemas; "
            "wynik jest walidacja fallback, a nie certyfikacja Portalu Uslug."
        )
        return False
    report.warn(
        "Znaleziono pliki kontraktu, ale nie podano PORTALCTL_VALIDATE_COMMAND; "
        "wykonano tylko lokalny walidator fallback."
    )
    return False


def main() -> int:
    report = Report()
    for name in REQUIRED_PLATFORM_FILES:
        if not (PLATFORM / name).is_file():
            report.error(f"Brak platform/{name}.")
    validate_manifest(report)
    validate_config(report)
    validate_compose_text(ROOT / "compose.yaml", managed=False, report=report)
    validate_compose_text(PLATFORM / "compose.yaml", managed=True, report=report)
    validate_compose_parser(ROOT / "compose.yaml", report)
    validate_compose_parser(PLATFORM / "compose.yaml", report)
    validate_versions(report)
    official = run_platform_validator(report)

    for warning in report.warnings:
        print(f"WARN: {warning}")
    for error in report.errors:
        print(f"ERROR: {error}", file=sys.stderr)
    if report.errors:
        print(
            f"FAIL: {len(report.errors)} bledow, {len(report.warnings)} ostrzezen.",
            file=sys.stderr,
        )
        return 1
    qualifier = "z walidatorem platformy" if official else "fallback (bez certyfikacji platformy)"
    print(f"OK: walidacja {qualifier}; {len(report.warnings)} ostrzezen.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
