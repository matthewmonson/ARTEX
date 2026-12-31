# Shared by the scripts here.
# shellcheck shell=bash
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit
AWS_REGION=$(npx tsx --print 'require("./lib/config").config.region')
export AWS_REGION AWS_PAGER=""

# output STACK NAME: prints one of a stack's outputs. Fails unless the stack is up.
output() {
  aws cloudformation describe-stacks --stack-name "$1" --output text \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" 2> /dev/null | grep -vx None
}
