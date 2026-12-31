#!/bin/bash
# Starts the AI model in the cheapest zone that has a machine free, then ARTEX, and connects.
set -euo pipefail
. "$(dirname "$0")/common.sh"

read -r type limit < <(npx tsx --print 'const { model } = require("./lib/config").config; `${model.instanceType} ${model.maxPrice}`')
prices=$(aws ec2 describe-spot-price-history --instance-types "$type" --product-descriptions Linux/UNIX \
  --start-time "$(date -u +%FT%TZ)" --query 'SpotPriceHistory[].[SpotPrice,AvailabilityZone]' --output text | sort -n)

attempt() { aws cloudformation describe-stacks --stack-name ArtexModel --query 'Stacks[0].StackId' --output text 2> /dev/null; }
deploy() { npx cdk deploy "$1" --context "modelZone=$zone" --require-approval never; }

# ARTEX knows the model by its address, so while one of the two is running, the other must match it.
zones=$(output ArtexModel ModelZone || output ArtexHost ModelZone || awk -v limit="$limit" '$1 <= limit { print $2 }' <<< "$prices")
running=
for zone in $zones; do
  echo "Starting the AI model in $zone: \$$(awk -v zone="$zone" '$2 == zone { printf "%.2f", $1 }' <<< "$prices") an hour"
  before=$(attempt || true)
  if deploy ArtexModel; then running=yes; break; fi
  if [ "$(attempt || true)" = "$before" ]; then exit 1; fi  # failed earlier than that, and cdk has said why
  reason=$(aws cloudformation describe-stack-events --stack-name ArtexModel --output text \
    --query "StackEvents[?ResourceStatus=='CREATE_FAILED'].ResourceStatusReason | [0]")
  case $reason in
    *"no Spot capacity"* | *"not have sufficient"*) echo "AWS has no $type free in $zone" ;;
    *"spot instance count exceeded"*) echo "Your AWS account may not start this GPU machine yet. See \"Before you start\" in README.md"; exit 1 ;;
    *) echo "$reason"; exit 1 ;;
  esac
done
if [ -z "$running" ] && output ArtexHost ModelZone > /dev/null; then
  echo "ARTEX is running and can only use a model in $zone. To try the other zones: npm stop, then npm start"
  exit 1
elif [ -z "$running" ]; then
  echo "No zone has a $type free for up to \$$limit an hour. Prices now:"
  echo "$prices"
  echo "Try again later, or raise model.maxPrice in lib/config.ts."
  exit 1
fi

deploy ArtexHost
exec bash scripts/connect.sh
