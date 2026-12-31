#!/bin/bash
# Shows the console of the GPU machine, which nobody can log in to.
set -euo pipefail
. "$(dirname "$0")/common.sh"
id=$(output ArtexModel InstanceId) || { echo "The AI model is not running. Start it with: npm start"; exit 1; }
aws ec2 get-console-output --instance-id "$id" --latest --query Output --output text |
  grep -aE '==>|rror|model' | grep -av 'SSM Agent' | tail -60
