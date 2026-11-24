#!/usr/bin/env bash
# Crée (si besoin) et déploie le runner sur Clever Cloud.
# Prérequis : `clever login` fait, dépôt git initialisé avec un commit.
#
#   CLEVER_ORG="mon-orga" RUNNER_TOKEN="glrt-..." ./deploy.sh
#
# Optionnels : APP_NAME, REGION, FLAVOR, RUNNER_CONCURRENT, RUNNER_NAME,
#              CACHE_S3_BUCKET (bucket Cellar déjà créé, add-on lié à l'app)
set -euo pipefail

: "${CLEVER_ORG:?CLEVER_ORG manquant (nom ou id de l organisation Clever Cloud)}"
: "${RUNNER_TOKEN:?RUNNER_TOKEN manquant (token glrt- cree dans GitLab)}"

APP_NAME="${APP_NAME:-gitlab-runner}"
REGION="${REGION:-par}"
FLAVOR="${FLAVOR:-M}"

if [ ! -f .clever.json ]; then
  clever create --type docker "$APP_NAME" --org "$CLEVER_ORG" --region "$REGION" --alias "$APP_NAME"
fi

clever scale --alias "$APP_NAME" --flavor "$FLAVOR" --instances 1
clever env set --alias "$APP_NAME" CC_MOUNT_DOCKER_SOCKET true
clever env set --alias "$APP_NAME" RUNNER_TOKEN "$RUNNER_TOKEN"
clever env set --alias "$APP_NAME" RUNNER_NAME "${RUNNER_NAME:-$APP_NAME}"
clever env set --alias "$APP_NAME" RUNNER_CONCURRENT "${RUNNER_CONCURRENT:-2}"
if [ -n "${CACHE_S3_BUCKET:-}" ]; then
  clever env set --alias "$APP_NAME" CACHE_S3_BUCKET "$CACHE_S3_BUCKET"
fi

clever deploy --alias "$APP_NAME"
