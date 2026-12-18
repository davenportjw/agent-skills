#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${ROOT_DIR}/bin"
mkdir -p "${OUT_DIR}"

if [[ "${1:-}" == "--all" ]]; then
  for target in darwin/arm64 darwin/amd64 linux/amd64 linux/arm64; do
    os="${target%/*}"
    arch="${target#*/}"
    echo "Building ${os}/${arch}..."
    (cd "${ROOT_DIR}" && CGO_ENABLED=0 GOOS="${os}" GOARCH="${arch}" go build -trimpath -ldflags="-s -w" -o "${OUT_DIR}/agy-fleet-${os}-${arch}" ./cmd/agy-fleet)
  done
fi

echo "Building local binary -> ${OUT_DIR}/agy-fleet"
(cd "${ROOT_DIR}" && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "${OUT_DIR}/agy-fleet" ./cmd/agy-fleet)
chmod +x "${OUT_DIR}/agy-fleet"
