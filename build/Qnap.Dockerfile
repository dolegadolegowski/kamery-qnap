# Standalone image for QNAP Container Station (x86-64): the app,
# MediaMTX and the Domofon hub (wicket and doorbell) in one container, host
# networking, no Portal and no Mac.
#
#   docker build --platform linux/amd64 -f build/Qnap.Dockerfile \
#     --build-context domofon=domofon-hub \
#     --build-arg APP_VERSION=0.5.0 --build-arg VCS_REF=$(git rev-parse HEAD) \
#     -t ghcr.io/dolegadolegowski/kamery-qnap:0.5.0 .
#
# Needs the app image imou-camera-viewer:$APP_VERSION and
# imou-camera-viewer-mediamtx:1.20.0 built first (see `make qnap-image`). The
# `domofon` build context is the hub's folder (package.json and src/; Node 22,
# no npm dependencies). The same image runs the self-updater as a second
# service (`python -m backend.app.updater`, see docs/QNAP.md).
ARG APP_VERSION=0.5.0
ARG NODE_IMAGE=node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
FROM imou-camera-viewer-mediamtx:1.20.0 AS mediamtx
FROM ${NODE_IMAGE} AS node

FROM imou-camera-viewer:${APP_VERSION}
ARG APP_VERSION=0.5.0
ARG VCS_REF=unknown
# GitHub repository the image is published from (owner/name): the updater reads
# its releases and the label links the ghcr.io package to it
ARG SOURCE_REPO=dolegadolegowski/kamery-qnap
LABEL org.opencontainers.image.title="Kamery i furtka – mozaika TV (QNAP)" \
      org.opencontainers.image.description="Podglad kamer, mozaika 3x3 dla telewizorow i Domofon (furtka, dzwonek) w sieci domowej" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.source="https://github.com/${SOURCE_REPO}"

COPY --from=mediamtx /mediamtx /usr/local/bin/mediamtx
# the hub needs Node 22 (glibc build, same Debian release as this image)
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=domofon package.json /opt/domofon/package.json
COPY --from=domofon src /opt/domofon/src
# public keys of the release signers: the updater installs only signed releases
COPY platform/qnap/release-keys/ /opt/kamery/release-keys/

USER root
# the hub's own mosaic (the Samsung doorbell window) runs below the hub and the
# app in priority, but above the always-on camera mosaic (nice 10): at a ring the
# doorbell picture comes first (mosaic.ffmpegPath in the hub configuration points here)
RUN printf '#!/bin/sh\nexec nice -n 5 ffmpeg "$@"\n' > /usr/local/bin/ffmpeg-nice \
 && chmod 0755 /usr/local/bin/ffmpeg-nice \
 && node --version
USER 10001:10001

# Host networking on the NAS: the web UI and the TV port avoid QTS's own ports;
# the hub keeps its port 8090.
# MediaMTX gets its configuration from backend/app/qnap.py at every start
# (127.0.0.1 only, non-default ports, API with a per-start password).
# The hub runs when DOMOFON_CONFIG exists (imported from the data bundle).
# Never put here a variable that platform/qnap/docker-compose.yml sets: on an update the
# updater drops container variables equal to the old image's ENV, so a YAML value equal
# to an ENV default would silently follow a later default (tests/unit/test_qnap_mode.py).
ENV PLATFORM_MODE=standalone \
    BASE_PATH=/ \
    DATA_DIR=/data \
    MAIN_LISTEN_PORT=8095 \
    TV_LISTEN_PORT=8091 \
    TV_OPEN_LAN=true \
    LAN_ONLY=true \
    FORWARDED_ALLOW_IPS=127.0.0.1 \
    IMPORT_DIR=/import \
    MASTER_KEY_FILE= \
    SERVICE_TOKEN_FILE= \
    SETTINGS_ACCESS_KEY_FILE= \
    BOOTSTRAP_BACKUP_FILE= \
    DOMOFON_CONFIG=/data/domofon/config.json \
    UPDATE_REPO=${SOURCE_REPO} \
    UPDATER_STATUS_FILE=/updater/status.json

EXPOSE 8095 8091 8090
VOLUME ["/data"]
# healthy = the app answers and, when the hub is configured, the hub answers too
# (a hub that cannot start, e.g. port 8090 taken, shows as "unhealthy")
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=4 \
  CMD ["python", "-c", "import os, urllib.request as u; u.urlopen('http://127.0.0.1:%s/platform/health/live' % os.environ.get('MAIN_LISTEN_PORT', '8095'), timeout=2).read(); c = os.environ.get('DOMOFON_CONFIG', ''); c and os.path.isfile(c) and u.urlopen('http://127.0.0.1:8090/healthz', timeout=2).read()"]
CMD ["python", "-m", "backend.app.qnap"]
