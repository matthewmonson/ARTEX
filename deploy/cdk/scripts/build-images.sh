#!/bin/bash
# Builds ARTEX from this checkout, uncommitted changes included, and packs every container image
# the ARTEX machine needs into one file. That machine cannot download anything itself.
set -euo pipefail
cd "$(dirname "$0")/.."
bash host/fetch-packages.sh

repo=$(git rev-parse --show-toplevel)
revision=$(git -C "$repo" log -1 --format=%H -- . ':!deploy')
context=$(mktemp -d)
trap 'rm -rf "$context"' EXIT
(cd "$repo" && git ls-files -z --cached --others --exclude-standard -- . ':!deploy' | tar --create --null --files-from=-) |
  tar --extract --directory "$context"

build() {
  echo "Building $1"
  docker build --quiet --platform linux/amd64 --file "$context/$2" --tag "artex/$1" \
    --build-arg "ARTEX_VERSION=main-${revision:0:8}" --build-arg "ARTEX_REVISION=$revision" "$context" > /dev/null
}
build panel Dockerfile
build runner Dockerfile.runner
build worker Dockerfile.worker
build egress-proxy Dockerfile.egress-proxy

copy() {
  docker pull --quiet --platform linux/amd64 "$2" > /dev/null
  docker tag "$2" "artex/$1"
}
copy postgres "$(sed -n 's/^ *image: \(postgres:[^ ]*@sha256:[0-9a-f]*\)$/\1/p' "$repo/docker-compose.yml")"
copy juice-shop bkimminich/juice-shop@sha256:c8288fd89be5f223479806211603c3de10c62fc650bba101772f2aef5abeef0d

images=(artex/panel artex/runner artex/worker artex/egress-proxy artex/postgres artex/juice-shop)
id=$(docker image inspect --format '{{.Id}}' "${images[@]}" | sha256sum | cut -d' ' -f1)
if [ "$id" = "$(cat build/images.id 2> /dev/null)" ]; then
  echo "Nothing changed since the last build"
  exit
fi
echo "Packing the images"
mkdir -p build
rm -f build/images.id
docker save "${images[@]}" | zstd -T0 -3 --quiet --force -o build/images.tar.zst
echo "$id" > build/images.id
du -h build/images.tar.zst
