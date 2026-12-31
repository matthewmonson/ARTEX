# Runs the model server on a fresh GPU machine, and ends the machine once nobody uses it. The CDK
# app puts this in the machine's user data, after the settings. Nobody can log in here, so progress
# goes to the machine's console: npm run model:log
# shellcheck shell=bash
set -euo pipefail

step() { echo "==> $(date -u +%T) $*"; }
give_up() {
  trap - ERR
  if docker inspect model &> /dev/null; then docker logs --tail 120 model 2>&1; fi
  step "FAILED. This machine ends in five minutes"  # until then its console can be read
  sleep 300
  shutdown -h now
  exit 1
}
trap give_up ERR

step "Preparing the local disk"
disk=/mnt/model
devices=(/dev/disk/by-id/nvme-Amazon_EC2_NVMe_Instance_Storage_*)  # part of the machine, and erased with it
mkfs.xfs -q -f "${devices[0]}"
install -d "$disk"
mount "${devices[0]}" "$disk"
systemctl stop docker.socket docker.service containerd.service
for name in docker containerd; do
  install -d "$disk/$name" "/var/lib/$name"
  mount --bind "$disk/$name" "/var/lib/$name"
done
systemctl start docker.service
# The server answers requests and never opens a connection itself.
for chain in DOCKER-USER INPUT; do
  iptables --wait -I $chain -i docker0 -m conntrack --ctstate NEW -j DROP
done

step "Copying the model and its server from S3"
aws s3 cp --only-show-errors "$SERVER_IMAGE" - | docker load --quiet &
server=$!
printf '[default]\ns3 =\n  preferred_transfer_client = crt\n' > /root/fast-copy
AWS_CONFIG_FILE=/root/fast-copy aws s3 cp --only-show-errors --recursive "$MODEL_FILES" "$disk/model"
wait $server

step "Loading the model into the GPU"
# The image loads the GPU driver at the same time as this script runs, which can take minutes.
systemctl start nvidia-kmod-load.service || true  # returns once that is done
for _ in $(seq 24); do nvidia-smi &> /dev/null && break; sleep 5; done
nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader
docker run --detach --name model --gpus all --ipc host --publish "$MODEL_PORT:8000" \
  --cap-drop ALL --security-opt no-new-privileges --volume "$disk/model:/model:ro" \
  --env HF_HUB_OFFLINE=1 --env VLLM_NO_USAGE_STATS=1 \
  artex/model-server --model /model --served-model-name "$MODEL_NAME" "${SERVER_ARGUMENTS[@]}"
until curl -fsS -m 5 -o /dev/null "http://127.0.0.1:$MODEL_PORT/health" 2> /dev/null; do
  sleep 5
  [ "$(docker inspect --format '{{.State.Running}}' model)" = true ]
done
step "The model is ready"

written() { curl -fsS -m 10 "http://127.0.0.1:$MODEL_PORT/metrics" | awk '/^vllm:generation_tokens_total/ {n += $2} END {printf "%d", n}'; }
quiet=0 before=0
while sleep 60; do
  [ "$(docker inspect --format '{{.State.Running}}' model)" = true ]
  now=$(written) || now=$before
  if ((now - before > 20)); then quiet=0; else quiet=$((quiet + 1)); fi
  before=$now
  if ((quiet >= IDLE_MINUTES)); then
    step "Not used for $IDLE_MINUTES minutes, shutting down"
    shutdown -h now
    exit
  fi
done
