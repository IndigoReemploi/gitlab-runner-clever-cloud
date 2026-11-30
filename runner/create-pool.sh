#!/usr/bin/env bash
# Creates and deploys a pool of runner apps: <prefix>1 ... <prefix>N.
# Existing apps are redeployed, missing ones are created, so it can be run
# again with a larger number to grow the pool.
#
#   CLEVER_ORG="my-org" NETWORK_GROUP="gitlab-runners" RUNNER_TOKEN="glrt-..." ./runner/create-pool.sh 4
#
# Optional: APP_PREFIX (default gitlab-runner-, must match the dispatcher's
# RUNNER_APP_PREFIX), plus everything runner/deploy.sh accepts.
set -euo pipefail

count="${1:?usage: create-pool.sh <number of runners>}"
prefix="${APP_PREFIX:-gitlab-runner-}"

for i in $(seq 1 "$count"); do
  echo "=== ${prefix}${i}"
  APP_NAME="${prefix}${i}" "$(dirname "$0")/deploy.sh"
done
