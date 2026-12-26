#!/usr/bin/env bash
set -euo pipefail
arch=$1
export DAVORA_HOME
DAVORA_HOME=$(mktemp -d)
export DAVORA_PORT=19687
trap 'if [[ -n ${pid:-} ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" || true; fi; rm -rf "$DAVORA_HOME"' EXIT
# Substitute a local release mirror so PRs never depend on a published asset.
hash=$(sha256sum "dist/davora-linux-$arch.tar.gz" | cut -d' ' -f1)
sed -e "s/@VERSION@/v0.0.0-test/g" -e "s/@AMD64@/$hash/g" -e "s/@ARM64@/$hash/g" \
  -e 's|https://github.com/ryanzen9/Davora/releases/download/$version|file://'"$PWD"'/dist|' \
  scripts/release/install.sh > "$DAVORA_HOME/install.sh"
sh "$DAVORA_HOME/install.sh" &
pid=$!
for attempt in {1..30}; do
  kill -0 "$pid"
  if [[ -f "$DAVORA_HOME/data/tls/cert.pem" ]] && curl -fsS --cacert "$DAVORA_HOME/data/tls/cert.pem" https://127.0.0.1:19687/api/ready | grep -qx ready; then exit 0; fi
  sleep 1
done
exit 1
