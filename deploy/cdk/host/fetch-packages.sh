#!/bin/bash
# Downloads Docker Engine, because Amazon Linux's own is older than the version 28 ARTEX needs.
# To upgrade it, change the versions and hashes in packages.sha256.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p packages
while read -r _ name; do
  [ -f "packages/$name" ] ||
    curl -fsSL -o "packages/$name" "https://download.docker.com/linux/centos/9/x86_64/stable/Packages/$name" &
done < packages.sha256
wait
(cd packages && sha256sum --check --strict --quiet ../packages.sha256)
