#!/bin/bash
# Copies the AI model and its server into your own storage, checking every file against its pinned
# hash. Needed once, and again after changing the model in lib/config.ts.
set -euo pipefail
. "$(dirname "$0")/common.sh"

build=$(aws codebuild start-build --project-name artex-model-import --query build.id --output text)
echo "Copying the model inside AWS. This takes 15 to 30 minutes and does not need this computer."
status=IN_PROGRESS
while [ "$status" = IN_PROGRESS ]; do
  sleep 15
  status=$(aws codebuild batch-get-builds --ids "$build" --query 'builds[0].buildStatus' --output text)
done
aws logs get-log-events --log-group-name /artex/model-import --log-stream-name "${build#*:}" \
  --query 'events[].[message]' --output text | grep -vE '^(\[Container\].*)?$' | tail -5
echo "$status"
[ "$status" = SUCCEEDED ]
