#!/bin/bash
# Host firewall. Docker runs the DOCKER-USER chain before its own rules and never edits it, so
# these limits hold for every container network, including the ones created per task.
set -euo pipefail
: "${RESOLVER:?}" "${MODEL_ADDR:?}"
uplink=$(ip -4 route show default | awk '{print $5; exit}')

{
  echo "*filter"
  echo ":DOCKER-USER - [0:0]"
  echo ":ARTEX-INPUT - [0:0]"

  echo "-A DOCKER-USER -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN"
  if [ -n "${LAB_IP:-}" ]; then
    # The practice target answers on one port and never opens a connection itself.
    echo "-A DOCKER-USER -i br-lab -j DROP"
    echo "-A DOCKER-USER -o br-lab -d $LAB_IP -p tcp --dport 3000 -j ACCEPT"
  fi
  echo "-A DOCKER-USER -i $uplink -j DROP"
  echo "-A DOCKER-USER ! -o $uplink -j RETURN"
  # Everything below is a container opening a connection that leaves this host.
  for proto in udp tcp; do
    echo "-A DOCKER-USER -d $RESOLVER -p $proto --dport 53 -j RETURN"
  done
  echo "-A DOCKER-USER -i br-model -d ${MODEL_ADDR%:*} -p tcp --dport ${MODEL_ADDR#*:} -j RETURN"
  for cidr in ${TARGET_CIDRS:-}; do
    echo "-A DOCKER-USER -d $cidr -j RETURN"
  done
  echo "-A DOCKER-USER -j DROP"

  # Nothing may connect to the host itself except the operator's tunnel.
  echo "-A ARTEX-INPUT -i lo -j RETURN"
  echo "-A ARTEX-INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN"
  echo "-A ARTEX-INPUT -i $uplink -p tcp --dport 22 -j RETURN"
  echo "-A ARTEX-INPUT -j DROP"
  echo "COMMIT"
} | iptables-restore --wait --noflush

iptables --wait -C INPUT -j ARTEX-INPUT 2>/dev/null || iptables --wait -I INPUT -j ARTEX-INPUT
