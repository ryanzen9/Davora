#!/bin/sh
# Published with a version and checksums embedded by the release job.
set -eu
install_davora() {
  umask 077
  version='@VERSION@'
  case "$(uname -s)/$(uname -m)" in
    Linux/x86_64) arch=amd64; checksum='@AMD64@' ;;
    Linux/aarch64|Linux/arm64) arch=arm64; checksum='@ARM64@' ;;
    *) echo 'Requires Linux amd64 or arm64. Use Docker on other platforms.' >&2; exit 1 ;;
  esac
  for tool in curl tar sha256sum openssl; do
    command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 1; }
  done
  root=${DAVORA_HOME:-"$HOME/.local/share/davora"}
  mkdir -p "$root"
  cd "$root"
  export DAVORA_DATA_DIR="$PWD/data"
  export DAVORA_HOST=127.0.0.1
  export DAVORA_PORT=${DAVORA_PORT:-8787}
  if [ ! -d "$version" ]; then
    tmp=$(mktemp -d .install-XXXXXXXX)
    trap 'rm -rf "$tmp"' EXIT
    url="https://github.com/ryanzen9/Davora/releases/download/$version/davora-linux-$arch.tar.gz"
    curl -fsSL --retry 3 "$url" -o "$tmp/package"
    printf '%s  %s\n' "$checksum" "$tmp/package" | sha256sum -c -
    mkdir "$tmp/app"
    tar -xzf "$tmp/package" -C "$tmp/app"
    "$tmp/app/bin/node" --version
    mv -T "$tmp/app" "$version"
    rm -rf "$tmp"
    trap - EXIT
  fi
  cd "$version"
  exec ./bin/node docker/start.mjs standalone
}
install_davora
