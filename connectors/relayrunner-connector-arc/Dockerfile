FROM --platform=$BUILDPLATFORM golang:1.25 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd/ ./cmd/
COPY internal/ ./internal/
ARG TARGETOS
ARG TARGETARCH
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w" -o /connector ./cmd/relayrunner-connector-arc

FROM scratch
COPY --from=build /connector /relayrunner-connector-arc
USER 65532:65532
ENTRYPOINT ["/relayrunner-connector-arc"]
