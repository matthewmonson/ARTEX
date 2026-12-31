#!/bin/bash
# Prepares the host and starts ARTEX. artex.service runs it on every boot, so each step is safe to
# repeat. Docker is never started any other way: containers only run behind the firewall, and
# ARTEX is stopped again if the self-test fails.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

SECRETS=/run/artex    # memory only
STATE=/var/lib/artex
USERNS_BASE=200000    # root inside a container is this unprivileged user on the host

set -a
DATA=/srv/artex       # the data volume
. ./host.env          # written by the instance's user data
set +a

step() { echo "==> $*"; }
trap 'echo "==> FAILED at line $LINENO"' ERR
compose() {
  docker compose --project-name artex --project-directory "$DATA" --env-file "$SECRETS/env" \
    -f docker-compose.yml -f docker-compose.aws.yml "$@"
}

step "Installing packages"
install -d "$STATE"
packages=$(sha256sum packages/*.rpm)
if [ "$packages" != "$(cat "$STATE/packages" 2> /dev/null)" ]; then
  dnf -y -q --setopt=install_weak_deps=False install packages/*.rpm
  echo "$packages" > "$STATE/packages"
fi
if [ ! -f /swapfile ]; then
  install -m 600 /dev/null /swapfile
  dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  mkswap /swapfile > /dev/null
fi
swapon /swapfile 2> /dev/null || true

step "Mounting the data volume"
device=/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${VOLUME_ID/-/}
for _ in $(seq 60); do [ -b "$device" ] && break; sleep 5; done  # attached after the instance starts
# Without -f, mkfs refuses a volume that already holds a filesystem.
blkid "$device" > /dev/null || mkfs.xfs -q -L artex "$device"
install -d "$DATA"
mountpoint -q "$DATA" || mount -o nodev,nosuid "$device" "$DATA"
xfs_growfs "$DATA" > /dev/null
install -d -m 700 -o $USERNS_BASE -g $USERNS_BASE "$DATA"/{data,keys,skills}
[ -d "$DATA/postgres" ] || install -d -m 700 -o $USERNS_BASE -g $USERNS_BASE "$DATA/postgres"

step "Applying the firewall"
./firewall.sh

step "Starting Docker"
id dockremap &> /dev/null || useradd --system --shell /sbin/nologin dockremap
echo "dockremap:$USERNS_BASE:65536" | tee /etc/subuid > /etc/subgid
# Lets the runner, which is root only inside its container, open the Docker socket.
getent group artex-docker > /dev/null || groupadd --gid $USERNS_BASE artex-docker
install -d /etc/docker /etc/systemd/system/docker.socket.d
printf '[Socket]\nSocketGroup=artex-docker\n' > /etc/systemd/system/docker.socket.d/group.conf
systemctl daemon-reload
cat > /etc/docker/daemon.json <<'JSON'
{
  "userns-remap": "dockremap",
  "no-new-privileges": true,
  "firewall-backend": "iptables",
  "default-address-pools": [{ "base": "172.20.0.0/14", "size": 26 }],
  "log-driver": "local"
}
JSON
systemctl stop docker.service docker.socket
systemctl start docker.service

step "Loading images"
if [ "$(cat "$STATE/images" 2> /dev/null)" != "$IMAGES" ]; then
  aws s3 cp --only-show-errors "$IMAGES" - | docker load --quiet
  echo "$IMAGES" > "$STATE/images"
fi

step "Loading secrets"
install -d -m 700 "$SECRETS"
umask 077
# Kept with the database, which only accepts the password it was created with.
[ -s "$DATA/database-password" ] || openssl rand -hex 32 > "$DATA/database-password"
[ -s "$SECRETS/runner-token" ] || openssl rand -hex 32 > "$SECRETS/runner-token"
cat > "$SECRETS/env" <<ENV
POSTGRES_PASSWORD=$(cat "$DATA/database-password")
ARTEX_RUNNER_TOKEN=$(cat "$SECRETS/runner-token")
ARTEX_LLM_PROVIDER=openai
ARTEX_LLM_BASE_URL=http://$MODEL_ADDR/v1
ARTEX_LLM_PRIVATE_ENDPOINTS=$MODEL_ADDR
ARTEX_LLM_MODEL=$MODEL_NAME
OPENAI_API_KEY=not-needed
ARTEX_SANDBOX=required
ARTEX_LANDLOCK=required
ARTEX_TASK_DNS=$RESOLVER
ARTEX_WORKER_IMAGE=artex/worker
ARTEX_EGRESS_PROXY_IMAGE=artex/egress-proxy
COMPOSE_PROFILES=${LAB_IP:+lab}
ENV
umask 022

step "Installing skills"
# Built-in skills come from the image and are refreshed with it; ones added in the panel stay.
panel=$(docker image inspect --format '{{.Id}}' artex/panel)
if [ "$(cat "$DATA/.skills-from" 2> /dev/null)" != "$panel" ]; then
  id=$(docker create artex/panel)
  docker cp -q "$id:/app/skills/." "$DATA/skills"
  docker rm "$id" > /dev/null
  chown -R $USERNS_BASE:$USERNS_BASE "$DATA/skills"
  echo "$panel" > "$DATA/.skills-from"
fi

step "Starting ARTEX"
compose up --detach --no-build --pull never --remove-orphans --wait --wait-timeout 300

step "Checking the sandbox"
if ! ./selftest.sh; then
  compose stop
  echo "==> The sandbox self-test failed, so ARTEX was stopped."
  exit 1
fi

step "ARTEX is running"
