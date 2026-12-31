#!/bin/bash
# Copies the AI model and its server from the internet to the model bucket. CodeBuild runs this
# outside ARTEX's network, where the machines can only read the result.
set -euo pipefail
: "${BUCKET:?}" "${MODEL_PREFIX:?}" "${SERVER_KEY:?}" "${REPOSITORY:?}" "${REVISION:?}" "${SERVER:?}"
export AWS_PAGER=""

stored() { aws s3api head-object --bucket "$BUCKET" --key "$1" > /dev/null 2>&1; }

copy_file() {  # HASH NAME: nothing is stored unless it matches its pinned hash
  local key="$MODEL_PREFIX/$2" file
  if stored "$key"; then return; fi
  file=$(mktemp)
  curl -fsSL --retry 5 --retry-all-errors -o "$file" "https://huggingface.co/$REPOSITORY/resolve/$REVISION/$2"
  if ! echo "$1  $file" | sha256sum --check --status; then
    echo "$2 does not match its hash in files.sha256"
    return 1
  fi
  aws s3 cp --only-show-errors "$file" "s3://$BUCKET/$key"
  rm "$file"
  echo "stored $2"
}
export -f stored copy_file
xargs -P 6 -L 1 bash -c 'set -euo pipefail; copy_file "$@"' _ < files.sha256

if ! stored "$SERVER_KEY"; then
  command -v zstd > /dev/null || dnf -y -q install zstd
  docker pull --quiet "$SERVER"
  docker tag "$SERVER" artex/model-server
  docker save artex/model-server | zstd -T0 -3 --quiet | aws s3 cp --only-show-errors - "s3://$BUCKET/$SERVER_KEY"
  echo "stored the model server"
fi

# Storage costs money, so earlier models and servers are deleted.
aws s3 rm --recursive "s3://$BUCKET" --exclude "$MODEL_PREFIX/*" --exclude "$SERVER_KEY"
echo "The model is ready to use"
