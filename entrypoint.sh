#!/bin/sh
# Génère config.toml depuis l'environnement puis lance le runner.
# Aucun `gitlab-runner register` : le token glrt- est réutilisable tel quel.
set -eu

: "${RUNNER_TOKEN:?RUNNER_TOKEN manquant (token d authentification glrt-...)}"

CONFIG=/etc/gitlab-runner/config.toml
mkdir -p "$(dirname "$CONFIG")"

# Relais devant le socket Docker.
# Le socket exposé par Clever Cloud coupe la connexion ~0,5 s après que le
# client a fermé stdin, dès que la sortie se tait. Le runner ferme toujours
# stdin après avoir envoyé le script : sans ce relais, tout job silencieux plus
# d'une demi-seconde (un git fetch suffit) échoue en "exit code 1" sans message.
# `ignoreeof` masque cette fermeture ; `-T` borne la durée de vie d'une
# connexion muette (donc aussi le silence maximal toléré pour un job).
DOCKER_SOCK="${DOCKER_SOCK:-/var/run/docker.sock}"
SHIM_SOCK=/run/docker-shim.sock
rm -f "$SHIM_SOCK"
socat -T "${DOCKER_SHIM_IDLE_TIMEOUT:-7200}" \
  "UNIX-LISTEN:${SHIM_SOCK},fork,ignoreeof" "UNIX-CONNECT:${DOCKER_SOCK}" &
shim_pid=$!

cat > "$CONFIG" <<EOF
concurrent = ${RUNNER_CONCURRENT:-2}
check_interval = 3
shutdown_timeout = ${RUNNER_SHUTDOWN_TIMEOUT:-600}
listen_address = "0.0.0.0:8080"

[[runners]]
  name = "${RUNNER_NAME:-clever-cloud}"
  url = "${GITLAB_URL:-https://gitlab.com}"
  token = "${RUNNER_TOKEN}"
  executor = "docker"
  request_concurrency = 2
  [runners.docker]
    host = "unix://${SHIM_SOCK}"
    image = "${RUNNER_DEFAULT_IMAGE:-alpine:3.21}"
    privileged = false
    pull_policy = ["if-not-present"]
    volumes = ["/cache"]
EOF

# Cache distribué sur Cellar (S3) : activé si un bucket est fourni.
# CELLAR_ADDON_* sont injectées par Clever Cloud quand l'add-on est lié à l'app.
if [ -n "${CACHE_S3_BUCKET:-}" ]; then
  cat >> "$CONFIG" <<EOF
  [runners.cache]
    Type = "s3"
    Shared = true
    [runners.cache.s3]
      ServerAddress = "${CELLAR_ADDON_HOST:?CELLAR_ADDON_HOST manquant}"
      AccessKey = "${CELLAR_ADDON_KEY_ID:?CELLAR_ADDON_KEY_ID manquant}"
      SecretKey = "${CELLAR_ADDON_KEY_SECRET:?CELLAR_ADDON_KEY_SECRET manquant}"
      BucketName = "${CACHE_S3_BUCKET}"
EOF
fi
chmod 600 "$CONFIG"

gitlab-runner run --config "$CONFIG" &
pid=$!

# Arrêt propre : SIGQUIT laisse finir les jobs en cours (SIGTERM les tuerait).
trap 'echo "arret demande : attente de la fin des jobs en cours"; kill -QUIT "$pid" 2>/dev/null || true' TERM INT QUIT

# `wait` est interrompu par le signal : on reboucle tant que le runner vit.
while kill -0 "$pid" 2>/dev/null; do
  wait "$pid" && status=0 || status=$?
done
kill "$shim_pid" 2>/dev/null || true
exit "${status:-0}"
