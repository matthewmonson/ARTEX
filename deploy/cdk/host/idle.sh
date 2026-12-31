#!/bin/bash
# Powers the machine off after IDLE_MINUTES with nobody connected and no answers from the model.
# That deletes the machine and its stack. The data volume stays.
set -euo pipefail
: "${IDLE_MINUTES:?}"

received() { cat /sys/class/net/br-model/statistics/tx_bytes 2> /dev/null || echo 0; }
connected() { [ -n "$(ss -Htn state established '( sport = :22 )')" ]; }

quiet=0 before=$(received)
while sleep 60; do
  now=$(received)
  if connected || ((now - before > 10000)); then quiet=0; else quiet=$((quiet + 1)); fi
  before=$now
  if ((quiet >= IDLE_MINUTES)); then
    echo "==> Not used for $IDLE_MINUTES minutes, powering off"
    systemctl poweroff
    exit
  fi
done
