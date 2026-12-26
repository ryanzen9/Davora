#!/usr/bin/env bash
set -euo pipefail
arch=$1
mkdir -p dist
for mode in standalone workerd; do
  image=davora-$mode:test
  test "$(docker image inspect "$image" --format '{{.Os}}/{{.Architecture}}')" = "linux/$arch"
  docker tag "$image" "davora-$mode:$arch"
  docker image inspect "$image" --format '{{.Os}}/{{.Architecture}} {{.Id}}'
done
# Use the same app and Node binary that passed the container tests.
docker run --rm --entrypoint tar davora-standalone:test \
  -C /app -cf - . -C /usr/local bin/node --transform='s,^LICENSE$,NODE-LICENSE,' LICENSE \
  | gzip -1 > "dist/davora-linux-$arch.tar.gz"
