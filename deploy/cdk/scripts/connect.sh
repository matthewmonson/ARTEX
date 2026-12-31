#!/bin/bash
# Opens ARTEX at http://localhost:8787 through a private tunnel and keeps it open until Ctrl-C.
set -euo pipefail
. "$(dirname "$0")/common.sh"

host=$(output ArtexHost InstanceId) || { echo "ARTEX is not running. Start it with: npm start"; exit 1; }
keys=$(mktemp -d)
trap 'kill $(jobs -p) 2> /dev/null; rm -rf "$keys"' EXIT
trap 'exit 0' INT  # ssh handles Ctrl-C itself, so without this the loop below would connect again
ssh-keygen -q -t ed25519 -N '' -f "$keys/id"

# Every login uses a throwaway key. AWS hands it to the machine only for someone with IAM
# permission, and only for 60 seconds.
on_host() {
  aws ec2-instance-connect send-ssh-public-key --instance-id "$host" --instance-os-user ec2-user \
    --ssh-public-key "file://$keys/id.pub" > /dev/null
  ssh -i "$keys/id" -o IdentitiesOnly=yes -o LogLevel=ERROR -o ConnectTimeout=20 -o ServerAliveInterval=30 \
    -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$keys/known_hosts" \
    -o ProxyCommand="aws ec2-instance-connect open-tunnel --instance-id $host" -l ec2-user "$@"
}

echo "Waiting for ARTEX to start"
for _ in $(seq 90); do
  read -r state restarts < <(on_host artex 'echo $(systemctl show -P ActiveState artex) $(systemctl show -P NRestarts artex)' 2> /dev/null) || true
  if [ "${state:-}" = active ] || [ "${restarts:-0}" -gt 0 ]; then break; fi
  sleep 10
done
if [ "${state:-}" != active ]; then
  echo "ARTEX did not start. Its log:"
  on_host artex sudo journalctl -u artex.service -n 40 --no-pager -o cat
  exit 1
fi

model_ready() { on_host artex 'sudo sh -c ". /opt/artex/host.env; curl -fs -m 5 -o /dev/null http://\$MODEL_ADDR/health"' 2> /dev/null; }
wait_for_model() {
  local log
  until model_ready; do
    if ! output ArtexModel InstanceId > /dev/null; then
      echo "The AI model is not running. Start it with: npm start"
      return
    elif log=$(bash scripts/model-log.sh) && [[ $log == *"==> "*" FAILED. "* ]]; then
      printf 'The AI model did not start. The end of its log:\n%s\n' "$log"
      return
    fi
    [ -n "${told:-}" ] || echo "The AI model is still starting. Wait for it before you create a task"
    told=yes
    sleep 15
  done
  echo "The AI model is ready"
}
wait_for_model &
# Printed only until the first sign-in.
on_host artex 'curl -s http://127.0.0.1:8787/api/auth/status | grep -q "\"initialized\":true" ||
  sudo docker logs artex-artex-1 2>&1 | grep -o "Setup token.*" | tail -1' || true

while true; do  # AWS closes a tunnel after an hour
  on_host -N -o ExitOnForwardFailure=yes -L 127.0.0.1:8787:127.0.0.1:8787 -o PermitLocalCommand=yes \
    -o LocalCommand='echo "ARTEX is at http://localhost:8787 (press Ctrl-C to disconnect)"' artex || true
  output ArtexHost InstanceId > /dev/null || { echo "ARTEX has been stopped"; exit; }
  sleep 2
done
