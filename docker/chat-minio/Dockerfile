FROM golang:1.25-bookworm AS build
ENV CGO_ENABLED=0 GOMAXPROCS=2
RUN go install github.com/minio/minio@RELEASE.2025-10-15T17-29-55Z

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/* \
  && mkdir /data && chown 10001:10001 /data
COPY --from=build /go/bin/minio /usr/local/bin/minio
USER 10001
ENTRYPOINT ["minio"]
