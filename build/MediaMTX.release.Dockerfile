# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
# MediaMTX 1.20.0 rebuilt from the immutable upstream release commit with Go 1.26.12
# and the security releases of the libraries below (the CI image scan fails on any
# fixable HIGH or CRITICAL finding; newer MediaMTX lines change the configuration).
FROM --platform=$BUILDPLATFORM golang:1.26.12-bookworm@sha256:3b99e9aac875be108f84977411858dff8155b1ee26f154a4c025139f7b3353ff AS build

ARG TARGETOS
ARG TARGETARCH

ADD --checksum=sha256:4e20ec55cfd3674622eb8a30cfe2c3823a2a67d3b63d52660e98ed2698457da7 \
    https://codeload.github.com/bluenviron/mediamtx/tar.gz/1b943637a4b5778bb929a7af7687b048fecaa03f \
    /tmp/mediamtx.tar.gz
RUN mkdir /src \
    && tar --extract --file=/tmp/mediamtx.tar.gz --gzip --strip-components=1 --directory=/src \
    && rm /tmp/mediamtx.tar.gz

WORKDIR /src
ENV CGO_ENABLED=0 \
    GOTOOLCHAIN=local
# go get checks every module against the Go checksum database (sum.golang.org)
RUN --mount=type=cache,target=/go/pkg/mod \
    go get github.com/pion/dtls/v3@v3.1.16 golang.org/x/net@v0.65.0 \
        golang.org/x/crypto@v0.62.0 golang.org/x/text@v0.45.0 \
    && go mod tidy \
    && go generate ./... \
    && printf 'v1.20.0' > internal/core/VERSION \
    && GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -buildvcs=false -ldflags='-s -w' -o /out/mediamtx .

FROM scratch

COPY --from=build /out/mediamtx /mediamtx
USER 65534:65534
ENTRYPOINT ["/mediamtx"]
