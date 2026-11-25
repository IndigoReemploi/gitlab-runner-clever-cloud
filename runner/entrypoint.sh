#!/bin/sh
# Generates config.toml from the environment, then starts the runner.
# No `gitlab-runner register`: the glrt- token is reusable as is.
set -eu

: "${RUNNER_TOKEN:?RUNNER_TOKEN manquant (token d authentification glrt-...)}"

CONFIG=/etc/gitlab-runner/config.toml
mkdir -p "$(dirname "$CONFIG")"

# Relay in front of the Docker socket.
# The socket Clever Cloud exposes drops the connection ~0.5 s after the client
# closes stdin, as soon as the output goes quiet. The runner always closes
# stdin once the script is sent: without this relay, any job silent for more
# than half a second (a git fetch is enough) fails with "exit code 1" and no
# message. `ignoreeof` hides that close; `-T` bounds the lifetime of a silent
# connection (and so the longest silence a job may have).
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

# Distributed cache on Cellar (S3): enabled when a bucket is given.
# CELLAR_ADDON_* are injected by Clever Cloud when the add-on is linked to the app.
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

# Graceful stop: SIGQUIT lets running jobs finish (SIGTERM would kill them).
trap 'echo "arret demande : attente de la fin des jobs en cours"; kill -QUIT "$pid" 2>/dev/null || true' TERM INT QUIT

# The signal interrupts `wait`: loop for as long as the runner is alive.
while kill -0 "$pid" 2>/dev/null; do
  wait "$pid" && status=0 || status=$?
done
kill "$shim_pid" 2>/dev/null || true
exit "${status:-0}"
