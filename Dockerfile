# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
FROM node:22.18.0-alpine3.22@sha256:1b2479dd35a99687d6638f5976fd235e26c5b37e8122f786fcd5fe231d63de5b AS frontend-build

WORKDIR /build/frontend
RUN corepack enable && corepack prepare pnpm@10.15.0 --activate
COPY frontend/package.json frontend/pnpm-lock.yaml frontend/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY frontend/ ./
ARG BASE_PATH=/
ENV VITE_BASE_PATH=${BASE_PATH}
RUN pnpm run build

FROM python:3.13.15-slim-bookworm@sha256:00faa2debb87529f9f0764e9491d8ba400a3678976616c3bd7cb193745ac20d1 AS python-build

ENV PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1
WORKDIR /build
# every package of the closure pinned with its hashes (uv pip compile --generate-hashes
# --universal, see backend/requirements.lock): a changed or new upstream release
# cannot slip into an image the owner signs
COPY backend/requirements.lock ./requirements.lock
RUN python -m pip install --prefix=/install --require-hashes --no-deps --requirement requirements.lock

FROM python:3.13.15-slim-bookworm@sha256:00faa2debb87529f9f0764e9491d8ba400a3678976616c3bd7cb193745ac20d1 AS runtime

ARG APP_VERSION=0.5.0
ARG VCS_REF=unknown
LABEL pl.imou-camera-viewer.tv-gateway="1" \
      org.opencontainers.image.title="Imou Camera Viewer" \
      org.opencontainers.image.description="Bezpieczny podglad kamer przez WWW" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}"

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    APP_VERSION=${APP_VERSION} \
    SERVICE_ID=imou-camera-viewer \
    PLATFORM_MODE=standalone \
    BASE_PATH=/ \
    DATA_DIR=/data \
    CONFIG_FILE= \
    MASTER_KEY_FILE=/run/secrets/master_key \
    SERVICE_TOKEN_FILE=/run/secrets/service_token \
    SETTINGS_ACCESS_KEY_FILE=/run/secrets/settings_access_key \
    MEDIAMTX_API_URL=http://mediamtx:9997 \
    MEDIAMTX_HLS_URL=http://mediamtx:8888

RUN groupadd --gid 10001 app \
    && useradd --uid 10001 --gid app --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin app \
    && install -d -o app -g app /app /data

WORKDIR /app
COPY --from=python-build /install /usr/local
RUN rm -rf \
    /usr/local/lib/python3.13/site-packages/pip \
    /usr/local/lib/python3.13/site-packages/pip-26.2.1.dist-info \
    /usr/local/lib/python3.13/site-packages/setuptools \
    /usr/local/lib/python3.13/site-packages/setuptools-84.0.0.dist-info \
    /usr/local/bin/pip \
    /usr/local/bin/pip3 \
    /usr/local/bin/pip3.13
COPY --chown=app:app backend/ ./backend/
COPY --from=frontend-build --chown=app:app /build/frontend/dist ./frontend/dist/

# ffmpeg composes the 3x3 TV mosaic (0.3.0); no recommends keeps the image small.
# upgrade: Debian security fixes published after the pinned base image was built
# (CI fails the build on any fixable HIGH or CRITICAL finding)
RUN apt-get update \
    && apt-get upgrade --yes \
    && apt-get install --yes --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

USER 10001:10001
# 8080: Portal route (web UI); 8081: TV-only listener behind the TV gateway
EXPOSE 8080 8081
VOLUME ["/data"]

HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=4 \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/platform/health/live', timeout=2).read()"]

STOPSIGNAL SIGTERM
CMD ["python", "-m", "backend.app.serve"]
