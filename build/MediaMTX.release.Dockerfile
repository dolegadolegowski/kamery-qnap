# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
# MediaMTX 1.20.0 rebuilt from the immutable upstream release commit with Go 1.26.6.
FROM --platform=$BUILDPLATFORM golang:1.26.6-bookworm@sha256:116d58cbd88c1297624acc6e967a060012422bacf9930927e23fb719189c6f36 AS build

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
RUN --mount=type=cache,target=/go/pkg/mod \
    go generate ./... \
    && printf 'v1.20.0' > internal/core/VERSION \
    && GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -buildvcs=false -ldflags='-s -w' -o /out/mediamtx .

FROM scratch

COPY --from=build /out/mediamtx /mediamtx
USER 65534:65534
ENTRYPOINT ["/mediamtx"]
