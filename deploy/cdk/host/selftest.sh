#!/bin/bash
# Checks, from inside containers, that the sandbox has no way out. Exits non-zero if an address
# that must be blocked answers, or if one that is needed does not.
set -euo pipefail
: "${AWS_REGION:?}" "${IMAGES:?}" "${MODEL_ADDR:?}"

# probe NETWORK EXPECTED HOST:PORT...   (EXPECTED is open or closed)
probe() {
  local network=$1 expected=$2; shift 2
  docker run --rm --cap-drop ALL --network "$network" --entrypoint bash artex/worker -c '
    network=$1 expected=$2; shift 2; pids= failed=0
    for target; do
      ( timeout 4 bash -c "exec 3<>/dev/tcp/${target%:*}/${target##*:}" 2>/dev/null && r=open || r=closed
        [ $r = $expected ] && v=ok || v=FAILED
        echo "    $v: $network -> $target is $r"; [ $v = ok ] ) & pids+=" $!"
    done
    for p in $pids; do wait $p || failed=1; done; exit $failed' _ "$network" "$expected" "$@"
}
ip_of() { docker inspect --format '{{with index .NetworkSettings.Networks "artex_default"}}{{.IPAddress}}{{end}}' "artex-$1-1"; }

# Looked up here, so that a failed lookup stops the test instead of passing as a blocked address.
bucket=${IMAGES#s3://}
s3=$(getent ahostsv4 "${bucket%%/*}.s3.$AWS_REGION.amazonaws.com" | awk 'NR == 1 {print $1}' | grep .)
host=$(ip -4 route get 169.254.169.254 | sed -n 's/.* src \([0-9.]*\).*/\1/p')
outside=(169.254.169.254:80 1.1.1.1:443 "$s3:443" "$host:22")
database=$(ip_of postgres):5432
panel=$(ip_of artex):8787

# A plain network, like the one all task traffic leaves from.
docker network inspect artex-selftest &> /dev/null || docker network create artex-selftest > /dev/null
trap 'docker network rm artex-selftest > /dev/null' EXIT

checks=(
  "artex-selftest closed ${outside[*]} $MODEL_ADDR $database"
  "artex_default closed ${outside[*]} $MODEL_ADDR"
  "artex_model-net closed ${outside[*]}"
  "artex_default open $database $panel"
)
if [ -n "${LAB_IP:-}" ]; then
  checks+=(
    "artex_lab-net closed ${outside[*]} $MODEL_ADDR $database $panel"
    "artex-selftest open $LAB_IP:3000"
  )
fi
pids=() result=0
for check in "${checks[@]}"; do
  # shellcheck disable=SC2086 # split into arguments on purpose
  probe $check & pids+=($!)
done
for pid in "${pids[@]}"; do wait "$pid" || result=1; done
exit $result
