SHELL := /bin/sh

PYTHON ?= $(if $(wildcard .venv/bin/python),.venv/bin/python,python3)
COMPOSE ?= docker compose
COREPACK := $(shell command -v corepack 2>/dev/null)
PNPM ?= $(if $(COREPACK),corepack pnpm@10.15.0,pnpm)
SERVICE_ID := imou-camera-viewer
APP_VERSION := 0.5.0
PACKAGE := dist/$(SERVICE_ID)-$(APP_VERSION).mspkg

.DEFAULT_GOAL := help

.PHONY: requirements-lock help bootstrap dev-install up down logs build test lint typecheck compose-validate \
	platform-validate platform-package platform-release platform-sign platform-sbom \
	platform-conformance-test platform-release-conformance qnap-image qnap-release \
	domofon-sync domofon-check domofon-test qnap-publish qnap-verify public-export

help:
	@echo "Imou Camera Viewer $(APP_VERSION)"
	@echo "  make bootstrap                  utworz .env, katalog importu i lokalne sekrety"
	@echo "  make dev-install                zainstaluj lokalne zaleznosci testowe"
	@echo "  make up                         zbuduj i uruchom tryb standalone"
	@echo "  make down                       zatrzymaj tryb standalone"
	@echo "  make test                       uruchom testy backendu i frontendu"
	@echo "  make platform-validate          walidacja zrodel (fallback bez kontraktu Portalu)"
	@echo "  make platform-package           utworz $(PACKAGE)"
	@echo "  make platform-release SIGNING_KEY=... PACKAGE_IMAGES_DIR=..."
	@echo "  make platform-sign SIGNING_KEY=/secure/key.pem"
	@echo "  make platform-conformance-test  test zrodel, paczki i opcjonalnie endpointow"
	@echo "  make platform-release-conformance SIGNING_PUBLIC_KEY=..."

bootstrap:
	sh scripts/bootstrap.sh

dev-install:
	python3 -m venv .venv
	.venv/bin/python -m pip install --requirement backend/requirements-dev.txt
	$(PNPM) --dir frontend install --frozen-lockfile

up:
	$(COMPOSE) up --build --detach

down:
	$(COMPOSE) down

logs:
	$(COMPOSE) logs --follow app mediamtx

build:
	$(COMPOSE) build

test:
	$(PYTHON) -m pytest
	$(PNPM) --dir frontend run test

lint:
	$(PYTHON) -m ruff check backend tests scripts
	$(PNPM) --dir frontend run lint

typecheck:
	$(PYTHON) -m mypy backend scripts
	$(PNPM) --dir frontend run typecheck

compose-validate:
	$(COMPOSE) -f compose.yaml config --quiet
	$(COMPOSE) -f platform/compose.yaml config --quiet

platform-validate:
	$(PYTHON) scripts/platform_validate.py

platform-sbom:
	$(PYTHON) scripts/generate_sbom.py --version $(APP_VERSION) --output dist/sbom.spdx.json

platform-package:
	$(PYTHON) scripts/package_platform.py --output $(PACKAGE)

platform-release:
	@test -n "$(SIGNING_KEY)" || { echo "Podaj SIGNING_KEY=/bezpieczna/sciezka/key.pem" >&2; exit 2; }
	@test -n "$(PACKAGE_IMAGES_DIR)" || { echo "Podaj PACKAGE_IMAGES_DIR=/bezpieczna/sciezka/images" >&2; exit 2; }
	$(PYTHON) scripts/package_platform.py --release --images-dir "$(PACKAGE_IMAGES_DIR)" \
		--signing-key "$(SIGNING_KEY)" --output $(PACKAGE)

platform-sign:
	@test -n "$(SIGNING_KEY)" || { echo "Podaj SIGNING_KEY=/bezpieczna/sciezka/key.pem" >&2; exit 2; }
	$(PYTHON) scripts/sign_package.py $(PACKAGE) --key "$(SIGNING_KEY)"

platform-conformance-test:
	$(PYTHON) scripts/platform_conformance.py --package $(PACKAGE)

platform-release-conformance:
	@test -n "$(SIGNING_PUBLIC_KEY)" || { echo "Podaj SIGNING_PUBLIC_KEY=/bezpieczna/sciezka/public.pem" >&2; exit 2; }
	$(PYTHON) scripts/platform_conformance.py --release --require-package \
		--public-key "$(SIGNING_PUBLIC_KEY)" --package $(PACKAGE)

# Standalone QNAP Container Station image (x86-64), see docs/QNAP.md.
# the QNAP image is published as ghcr.io/<owner>/kamery-qnap (see docs/QNAP.md,
# "Aktualizacje"); the same name is used for local builds and the import archive
QNAP_REPO ?= dolegadolegowski/kamery-qnap
QNAP_NAME := ghcr.io/$(shell echo $(QNAP_REPO) | tr '[:upper:]' '[:lower:]')
QNAP_IMAGE := $(QNAP_NAME):$(APP_VERSION)
QNAP_DIST := dist/qnap-$(APP_VERSION)
# the Domofon hub (wicket and doorbell) built into the QNAP image lives in
# domofon-hub/; DOMOFON_SOURCE is the working copy it is synced from (set it in
# local.mk, which is not committed, together with PUBLIC_DIR and PRIVATE_JSON)
-include local.mk
DOMOFON_SERVER ?= domofon-hub
DOMOFON_SOURCE ?=
# tests of the Domofon project itself (Mac scripts, docs, TV app build), not of the hub
DOMOFON_PROJECT_TESTS := cli deploy-files mac-scripts openapi
DOMOFON_RSYNC := rsync -a --omit-dir-times --delete --exclude node_modules --exclude .DS_Store \
	$(foreach t,$(DOMOFON_PROJECT_TESTS),--exclude test/$(t).test.js)

domofon-sync:
	test -n "$(DOMOFON_SOURCE)" && test -d "$(DOMOFON_SOURCE)/src"
	$(DOMOFON_RSYNC) "$(DOMOFON_SOURCE)/package.json" "$(DOMOFON_SOURCE)/src" "$(DOMOFON_SOURCE)/test" domofon-hub/

# a local build must not silently ship a hub that differs from the working copy
domofon-check:
	@if [ -n "$(DOMOFON_SOURCE)" ] && [ ! -d "$(DOMOFON_SOURCE)/src" ]; then \
		echo "DOMOFON_SOURCE=$(DOMOFON_SOURCE) is not the hub folder (no src/ there; write the full path, without ~)"; exit 1; \
	fi
	@if [ -n "$(DOMOFON_SOURCE)" ]; then \
		out=$$($(DOMOFON_RSYNC) --dry-run --itemize-changes "$(DOMOFON_SOURCE)/package.json" "$(DOMOFON_SOURCE)/src" "$(DOMOFON_SOURCE)/test" domofon-hub/); \
		if [ -n "$$out" ]; then echo "$$out"; echo "domofon-hub/ differs from $(DOMOFON_SOURCE): run make domofon-sync"; exit 1; fi; \
	fi

domofon-test:
	cd domofon-hub && node --test test/*.test.js

qnap-image: domofon-check
	# always multi-arch (cached): a local `make up` may have left an arm64-only tag
	docker build --builder desktop-linux --platform linux/amd64,linux/arm64 --provenance=false --sbom=false \
		-f build/MediaMTX.release.Dockerfile -t imou-camera-viewer-mediamtx:1.20.0 .
	docker build --builder desktop-linux --platform linux/amd64,linux/arm64 --provenance=false --sbom=false \
		--build-arg APP_VERSION=$(APP_VERSION) --build-arg VCS_REF=$$(git rev-parse --short HEAD) \
		-t imou-camera-viewer:$(APP_VERSION) .
	docker build --builder desktop-linux --platform linux/amd64,linux/arm64 --provenance=false --sbom=false \
		-f build/Qnap.Dockerfile --build-context domofon=$(DOMOFON_SERVER) \
		--build-arg APP_VERSION=$(APP_VERSION) --build-arg VCS_REF=$$(git rev-parse HEAD) \
		--build-arg SOURCE_REPO=$(QNAP_REPO) -t $(QNAP_IMAGE) .

# release files for a manual install (Container Station -> Obrazy -> Importuj);
# `make qnap-publish` builds them too, signs and publishes them (docs/QNAP-RELEASE.md)
qnap-release: qnap-image
	mkdir -p $(QNAP_DIST)
	# only this target's own files: a release folder never holds anything else
	# (qnap-publish refuses one that does, so nothing private is ever uploaded)
	cd $(QNAP_DIST) && rm -f kamery-qnap-$(APP_VERSION)-amd64.tar docker-compose.yml INSTRUKCJA.md \
		SHA256SUMS release.json release.json.sig oci-amd64.tar
	docker image save --platform linux/amd64 $(QNAP_IMAGE) -o $(QNAP_DIST)/oci-amd64.tar
	# Container Station 3 accepts only the classic `docker save` layout; the archive
	# carries the version tag and "stable", the tag the application YAML uses
	python3 -I build/docker_legacy_archive.py $(QNAP_DIST)/oci-amd64.tar $(QNAP_DIST)/kamery-qnap-$(APP_VERSION)-amd64.tar $(QNAP_IMAGE),$(QNAP_NAME):stable
	rm -f $(QNAP_DIST)/oci-amd64.tar
	sed 's/@VERSION@/$(APP_VERSION)/g' platform/qnap/docker-compose.yml > $(QNAP_DIST)/docker-compose.yml
	sed 's/VERSION/$(APP_VERSION)/g' docs/QNAP.md > $(QNAP_DIST)/INSTRUKCJA.md
	cd $(QNAP_DIST) && shasum -a 256 kamery-qnap-$(APP_VERSION)-amd64.tar docker-compose.yml > SHA256SUMS

# build, push, sign and publish a release from a clean checkout of the public
# repository at the tag (the signing key stays on this machine): docs/QNAP-RELEASE.md
qnap-publish:
	test -n "$(TAG)" || (echo "usage: make qnap-publish TAG=v$(APP_VERSION)"; exit 1)
	test -x .venv/bin/python || (echo "run make dev-install here first (the release script needs the cryptography package)"; exit 1)
	$(PYTHON) build/release_sign.py publish $(TAG)

# check release files downloaded from GitHub against the signing key id shown in the
# panel (O aplikacji -> Aktualizacje):
#   make qnap-verify DIR=$HOME/Downloads/kamery-0.4.1 KEY=ID_KLUCZA_Z_PANELU
qnap-verify:
	test -n "$(DIR)" -a -n "$(KEY)" || (echo "usage: make qnap-verify DIR=folder-with-release-files KEY=key-id [PUBKEY=file.pub]"; exit 1)
	$(PYTHON) build/release_sign.py verify "$(DIR)" --key "$(KEY)" $(if $(PUBKEY),--pubkey "$(PUBKEY)")

# copy what may be public into the public repository's working copy, after a scan
# for secrets and private values (PUBLIC_DIR, PRIVATE_JSON, PRIVATE_SUBNET and the
# optional PRIVATE_STORE / PRIVATE_ALLOW come from local.mk; the Domofon hub copy
# must match DOMOFON_SOURCE)
public-export: domofon-check
	test -n "$(PUBLIC_DIR)" || (echo "set PUBLIC_DIR in local.mk"; exit 1)
	test -n "$(DOMOFON_SOURCE)" || (echo "set DOMOFON_SOURCE in local.mk"; exit 1)
	test -n "$(PRIVATE_JSON)" || (echo "set PRIVATE_JSON in local.mk (the real configuration files)"; exit 1)
	test -n "$(PRIVATE_SUBNET)" || (echo "set PRIVATE_SUBNET in local.mk (the home network, e.g. 10.0.0.0/24)"; exit 1)
	$(PYTHON) build/public_export.py "$(PUBLIC_DIR)" $(foreach f,$(PRIVATE_JSON),--private-json "$(f)") \
		$(if $(PRIVATE_SUBNET),--private-subnet "$(PRIVATE_SUBNET)") \
		$(foreach f,$(PRIVATE_STORE),--private-store "$(f)") \
		$(if $(PRIVATE_ALLOW),--private-allow "$(PRIVATE_ALLOW)")

# the image installs backend/requirements.lock (every package with its hashes); after
# changing backend/requirements.txt regenerate it and review the diff
requirements-lock:
	uv pip compile backend/requirements.txt --generate-hashes --universal --python-version 3.13 \
		--no-header --quiet -o backend/requirements.lock
