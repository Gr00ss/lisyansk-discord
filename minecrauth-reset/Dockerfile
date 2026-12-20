# syntax=docker/dockerfile:1
FROM golang:1.25-bookworm AS build

ADD --checksum=sha256:c9fe89f9e97a8160afbf0d31769a63389c936cb55b1645c73d43a9d69350f324 https://codeload.github.com/achetronic/minecrauth/tar.gz/2245e4733bc53d59f6a1469de0546dc710a0d172 /tmp/minecrauth.tar.gz
COPY reset-ttl.patch /tmp/reset-ttl.patch
WORKDIR /src
RUN tar -xzf /tmp/minecrauth.tar.gz --strip-components=1 && patch -p1 < /tmp/reset-ttl.patch

ENV CGO_ENABLED=0
RUN go test ./internal/httpserver -run '^TestHTTPServer_PasswordReset$' -count=1
RUN go build -buildvcs=false -trimpath -ldflags="-s -w" -o /out/minecrauth ./cmd/minecrauth

FROM gcr.io/distroless/static:nonroot
COPY --from=build /out/minecrauth /usr/local/bin/minecrauth
EXPOSE 25585
ENTRYPOINT ["/usr/local/bin/minecrauth"]
CMD ["--config", "/config/config.yaml"]
