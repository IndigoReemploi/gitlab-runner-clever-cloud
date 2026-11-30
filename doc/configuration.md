# Configuration

What the [quickstart](quickstart.md) leaves out: settings shared between the
runners, the cache, the size of the pool, and every variable of the runner
apps and of the dispatcher.

## Shared settings and cache

The [quickstart](quickstart.md) writes the runner token on each app. Put the settings shared by
all runners in a configuration add-on instead, so that changing the token
later is a single edit instead of one per app:

```sh
clever addon create config-provider gitlab-runner-config --org "my-org" --yes
clever config-provider set gitlab-runner-config RUNNER_CONCURRENT 2
clever config-provider set gitlab-runner-config CACHE_S3_BUCKET my-cache-bucket   # optional
```

Set `RUNNER_TOKEN` on the add-on from the Clever Cloud console, so the token
stays out of your shell history. Then deploy the runner apps with the name of
the add-on in place of the token:

```sh
CLEVER_ORG="my-org" NETWORK_GROUP="gitlab-runners" \
  CONFIG_ADDON="gitlab-runner-config" CACHE_ADDON="my-cellar" \
  ./runner/create-pool.sh 4
```

`CACHE_ADDON` is optional: it links an existing Cellar add-on, which provides
the three `CELLAR_ADDON_*` variables. Create the bucket named in
`CACHE_S3_BUCKET` yourself. Do not set `CACHE_S3_BUCKET` without linking a
Cellar add-on: the runner then refuses to start.

To change a shared setting, for example the runner token, edit the add-on and
restart the runners. A runner reads its settings when it starts, so stopped
runners need nothing; stop the started ones while they are idle and the
dispatcher starts them again when jobs arrive.

## Pool size

To grow the pool, deploy one more app with the next number. To shrink it,
delete an app. The dispatcher picks up the change at its next poll.

```sh
CLEVER_ORG="my-org" NETWORK_GROUP="gitlab-runners" \
  CONFIG_ADDON="gitlab-runner-config" CACHE_ADDON="my-cellar" \
  APP_NAME="gitlab-runner-5" ./runner/deploy.sh
```

Keep each runner app at exactly one instance: the dispatcher reads one job
count per app.

## Clever Cloud account

Use a dedicated Clever Cloud organisation if you can, and create the
dispatcher's API token from an account that belongs to that organisation only.
The token has the rights of its account, so this is what keeps the dispatcher
away from your other apps.

## Runner settings

From the configuration add-on, or set on each app:

| Variable | Default | Purpose |
|---|---|---|
| `RUNNER_TOKEN` | required | Runner authentication token (`glrt-...`) |
| `APP_FOLDER` | set to `runner` by `deploy.sh` | Tells Clever Cloud which folder to build |
| `CC_MOUNT_DOCKER_SOCKET` | set to `true` by `deploy.sh` | Exposes the Docker socket in the container |
| `RUNNER_CONCURRENT` | `2` | Jobs run in parallel on the runner |
| `RUNNER_NAME` | set to the app name by `deploy.sh` | Name shown in runner logs. Per app, not shared |
| `RUNNER_DEFAULT_IMAGE` | `alpine:3.21` | Image for jobs without `image:` |
| `GITLAB_URL` | `https://gitlab.com` | GitLab instance |
| `RUNNER_SHUTDOWN_TIMEOUT` | `600` | Seconds allowed for a forced shutdown |
| `DOCKER_SHIM_IDLE_TIMEOUT` | `7200` | Longest silence, in seconds, a job may have before being cut |
| `CACHE_S3_BUCKET` | unset | Cellar bucket name. The cache is off when unset |
| `CELLAR_ADDON_HOST` | unset | Cellar host, for example `cellar-c2.services.clever-cloud.com` |
| `CELLAR_ADDON_KEY_ID` | unset | Cellar access key |
| `CELLAR_ADDON_KEY_SECRET` | unset | Cellar secret key |

The three `CELLAR_ADDON_*` variables are injected automatically when a Cellar
add-on is linked to the app.

## Dispatcher settings

| Variable | Default | Purpose |
|---|---|---|
| `GITLAB_TOKEN` | required | Group access token with `read_api` |
| `GITLAB_GROUP` | required | Full path of the GitLab group to watch |
| `CC_API_TOKEN` or `CLEVER_API_TOKEN` | required | Clever Cloud API token |
| `RUNNER_ORG_ID` | required | Clever Cloud organisation of the runner apps (`orga_...`) |
| `RUNNER_NETWORK_GROUP_ID` | required | Id (`ng_...`, not the label) of the Network Group the dispatcher and the runner apps are linked to |
| `RUNNER_APP_PREFIX` | `gitlab-runner-` | Every Docker app of the organisation whose name starts with this prefix is a runner of the pool |
| `APP_FOLDER` | required, `dispatcher` | Tells Clever Cloud which folder to run |
| `RUNNER_TAGS` | `clever` | Comma-separated tags of the runner |
| `JOBS_PER_RUNNER` | `2` | Must equal the runners' `RUNNER_CONCURRENT` |
| `IDLE_STOP_SECONDS` | `300` | How long a surplus runner must be idle before it is stopped |
| `UNREACHABLE_SECONDS` | `180` | How long a started runner may stay unreadable before another runner is started in its place. Keep it above the time a runner takes to start |
| `POLL_SECONDS` | `30` | Polling interval |
| `DRY_RUN` | unset | `true` logs decisions without acting on the runner apps |
| `VERBOSE` | unset | `true` logs every poll. By default a line is logged only when the observed state changes |
| `GITLAB_URL` | `https://gitlab.com` | GitLab instance |
| `CLEVER_API_URL` | `https://api-bridge.clever-cloud.com` | Clever Cloud API endpoint for API tokens |

The dispatcher checks these values when it starts and refuses to start on an
invalid one, naming the variable: a Network Group given by its label, a
duration or a count that is not a whole number of at least 1, `DRY_RUN` or
`VERBOSE` set to anything but `true` or `false`, a URL that is not http(s). A
blank variable counts as unset.

The dispatcher has no dependencies and no build step: Node 24 runs the
TypeScript sources directly.

## Cache clean-up

GitLab Runner never deletes cache archives from the bucket. Set an expiration
rule on it, here 14 days:

```sh
export AWS_ENDPOINT_URL=https://cellar-c2.services.clever-cloud.com
export AWS_DEFAULT_REGION=us-east-1
aws s3api put-bucket-lifecycle-configuration \
  --bucket my-cache-bucket \
  --lifecycle-configuration '{"Rules":[{"ID":"expire-ci-cache","Status":"Enabled","Filter":{"Prefix":""},"Expiration":{"Days":14}}]}'
```

Cellar accepts and returns this rule. Whether it actually deletes objects after
the delay has not been observed yet.
