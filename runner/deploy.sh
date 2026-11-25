#!/usr/bin/env bash
# Creates (if needed) and deploys ONE runner app on Clever Cloud.
# Run it once per runner of the pool, with a different APP_NAME each time.
# Prerequisites: `clever login` done, git repository with at least one commit.
#
#   CLEVER_ORG="my-org" RUNNER_TOKEN="glrt-..." APP_NAME="gitlab-runner-1" ./runner/deploy.sh
#
# Optional: REGION, FLAVOR, RUNNER_CONCURRENT, RUNNER_NAME,
#           CACHE_S3_BUCKET (existing Cellar bucket, add-on linked to the app)
set -euo pipefail

: "${CLEVER_ORG:?CLEVER_ORG is missing (Clever Cloud organisation name or id)}"
: "${RUNNER_TOKEN:?RUNNER_TOKEN is missing (glrt- token created in GitLab)}"

APP_NAME="${APP_NAME:-gitlab-runner-1}"
REGION="${REGION:-par}"
FLAVOR="${FLAVOR:-L}"

# clever needs the repository root, where .clever.json lives.
cd "$(dirname "$0")/.."

if ! clever status --alias "$APP_NAME" >/dev/null 2>&1; then
  clever create --type docker "$APP_NAME" --org "$CLEVER_ORG" --region "$REGION" --alias "$APP_NAME"
fi

# Exactly one instance per app: the dispatcher starts and stops whole apps.
clever scale --alias "$APP_NAME" --flavor "$FLAVOR" --instances 1
clever env set --alias "$APP_NAME" APP_FOLDER runner
clever env set --alias "$APP_NAME" CC_MOUNT_DOCKER_SOCKET true
clever env set --alias "$APP_NAME" RUNNER_TOKEN "$RUNNER_TOKEN"
clever env set --alias "$APP_NAME" RUNNER_NAME "${RUNNER_NAME:-$APP_NAME}"
clever env set --alias "$APP_NAME" RUNNER_CONCURRENT "${RUNNER_CONCURRENT:-2}"
if [ -n "${CACHE_S3_BUCKET:-}" ]; then
  clever env set --alias "$APP_NAME" CACHE_S3_BUCKET "$CACHE_S3_BUCKET"
fi

clever deploy --alias "$APP_NAME"
