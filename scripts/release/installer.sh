#!/usr/bin/env bash
set -euo pipefail
digest() { sha256sum "dist/davora-linux-$1.tar.gz" | cut -d' ' -f1; }
amd64=$(digest amd64)
arm64=$(digest arm64)
sed -e "s/@VERSION@/$1/g" -e "s/@AMD64@/$amd64/g" -e "s/@ARM64@/$arm64/g" \
  scripts/release/install.sh > dist/install.sh
