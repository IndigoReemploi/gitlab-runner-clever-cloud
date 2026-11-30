#!/usr/bin/env bash
# Creates (if needed) and deploys ONE runner app on Clever Cloud.
# Run it once per runner of the pool, with a different APP_NAME each time,
# or use create-pool.sh.
# Prerequisites: `clever login` and `clever features enable ng` done, git
# repository with at least one commit, Network Group created (see
# doc/quickstart.md).
#
# With a shared configuration add-on (recommended, see doc/configuration.md):
#   CLEVER_ORG="my-org" NETWORK_GROUP="gitlab-runners" CONFIG_ADDON="gitlab-runner-config" \
#     APP_NAME="gitlab-runner-1" ./runner/deploy.sh
#
# Without one, the settings are written on the app itself:
#   CLEVER_ORG="my-org" NETWORK_GROUP="gitlab-runners" RUNNER_TOKEN="glrt-..." \
#     APP_NAME="gitlab-runner-1" ./runner/deploy.sh
#
# Optional: REGION, FLAVOR, CACHE_ADDON (Cellar add-on to link), and without
#           CONFIG_ADDON: RUNNER_CONCURRENT, CACHE_S3_BUCKET
set -euo pipefail

: "${CLEVER_ORG:?CLEVER_ORG is missing (Clever Cloud organisation name or id)}"
: "${NETWORK_GROUP:?NETWORK_GROUP is missing (label or id of the Network Group the dispatcher is linked to)}"
if [ -z "${CONFIG_ADDON:-}" ]; then
  : "${RUNNER_TOKEN:?set CONFIG_ADDON (shared configuration add-on) or RUNNER_TOKEN (glrt- token)}"
fi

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
clever env set --alias "$APP_NAME" RUNNER_NAME "$APP_NAME"

app_id="$(clever status --alias "$APP_NAME" --format json | sed -n 's/.*"id": *"\(app_[^"]*\)".*/\1/p')"
: "${app_id:?could not read the id of $APP_NAME from clever status}"

# The dispatcher reads the runner's metrics through the Network Group.
# Linking twice is refused by Clever Cloud; that is fine on a redeploy.
clever ng link "$app_id" "$NETWORK_GROUP" --org "$CLEVER_ORG" || true

# No public address: on the port of its metrics, GitLab Runner also serves the
# URL of every running job and Go profiling. Removing a domain that is already
# gone is refused; that is fine on a redeploy.
clever domain rm "${app_id/app_/app-}.cleverapps.io" --alias "$APP_NAME" || true

if [ -n "${CONFIG_ADDON:-}" ]; then
  # RUNNER_TOKEN, RUNNER_CONCURRENT, CACHE_S3_BUCKET... come from the add-on.
  # Linking twice is refused by Clever Cloud; that is fine on a redeploy.
  clever service link-addon "$CONFIG_ADDON" --alias "$APP_NAME" || true
else
  clever env set --alias "$APP_NAME" RUNNER_TOKEN "$RUNNER_TOKEN"
  clever env set --alias "$APP_NAME" RUNNER_CONCURRENT "${RUNNER_CONCURRENT:-2}"
  if [ -n "${CACHE_S3_BUCKET:-}" ]; then
    clever env set --alias "$APP_NAME" CACHE_S3_BUCKET "$CACHE_S3_BUCKET"
  fi
fi
if [ -n "${CACHE_ADDON:-}" ]; then
  clever service link-addon "$CACHE_ADDON" --alias "$APP_NAME" || true
fi

clever deploy --alias "$APP_NAME"
