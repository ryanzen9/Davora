#!/usr/bin/env bash
set -euo pipefail
version=${GITHUB_REF_NAME#v}
registry="ghcr.io/${GITHUB_REPOSITORY_OWNER,,}"
for arch in amd64 arm64; do
  docker load -i "dist/images-$arch.tar.gz"
done
for mode in standalone workerd; do
  repo="$registry/davora-$mode"
  sources=()
  for arch in amd64 arm64; do
    image="davora-$mode:$arch"
    test "$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')" = "linux/$arch"
    ref="$repo:build-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$arch"
    docker tag "$image" "$ref"
    docker push "$ref"
    sources+=("$ref")
  done
  docker buildx imagetools create -t "$repo:$version" "${sources[@]}"
  docker buildx imagetools inspect --raw "$repo:$version" > "$mode.json"
  jq -e '[.manifests[].platform | select(.os=="linux") | .architecture] | sort == ["amd64","arm64"]' "$mode.json"
  digest=$(sha256sum "$mode.json" | cut -d' ' -f1)
  docker buildx imagetools inspect "$repo@sha256:$digest"
  printf '%s=%s\n' "$mode" "$repo@sha256:$digest" >> "$GITHUB_OUTPUT"
done
