# GitLab runners on Clever Cloud

<p align="center">
  <img src="assets/logo.svg" alt="GitLab runners on Clever Cloud" width="120">
</p>
<p align="center">
  <sub>Unofficial project, not affiliated with GitLab or Clever Cloud, whose names are trademarks of their respective owners.</sub>
</p>

Self-hosted GitLab CI runners for gitlab.com, running on Clever Cloud with the
`docker` executor, plus a small dispatcher that starts runners when jobs are
waiting and stops each runner once it has nothing left to do.

Inspired by [CleverCloud/gitlab-runner-generators](https://github.com/CleverCloud/gitlab-runner-generators)
(2018), rewritten for current GitLab and Clever Cloud.

> **This is a proof of concept / MVP.** It was built and tested for a single
> use case: one gitlab.com Premium group of about 36 projects, around 5,000 CI
> minutes a month concentrated at the same hours, trusted internal projects
> only, and jobs that use `image:` without privileged mode. It has not been
> tested on other setups (self-managed GitLab, other Clever Cloud regions or
> flavors, larger groups, untrusted code), and it has not run in production
> over time. Expect to adapt it, and review the [limitations](#limitations)
> before relying on it.

> **Written with the help of AI.** The code and this documentation were
> written with an AI coding assistant (Claude Code), directed by a human and
> tested on the setup described above. Read the code before you run it on your
> own infrastructure.

## Status

| Part | State |
|---|---|
| Runner app, `docker` executor, Cellar cache | Working, validated with real jobs |
| Dispatcher, first version (one app scaled from 0 to N instances) | Validated with real jobs, then replaced by the pool version. No longer in the code, see the git history |
| Dispatcher, pool version described here (one app per runner) | Validated with real jobs on a 3-runner test pool: cold start, peak, stopping idle runners while others keep working. In use since 2026-11-25 on a pool of 6 runners, flavor L |
| Runner metrics read through a Network Group, runner apps without a public domain | Reading through the group validated on one runner on 2026-11-30. Running a runner app without a public domain has not been tested yet |

## How it works

```
                 every 30 s                       start / stop one app
  gitlab.com  <--------------  dispatcher (nano)  -------------------->  Clever Cloud API
      ^                             |
      |  jobs                       |  reads each runner's job count (/metrics, private network)
      |                             v
      +----------------------  gitlab-runner-1 ... gitlab-runner-N  (one instance each)
```

- **Runner apps** (Docker apps, `runner/` folder). A pool of identical apps,
  each running a single GitLab Runner instance. Jobs run in sibling containers
  on the instance, through the Docker socket that Clever Cloud exposes with
  `CC_MOUNT_DOCKER_SOCKET=true`. All apps share the same runner authentication
  token. A stopped app costs nothing.
- **Dispatcher** (Node app, `dispatcher/` folder). Always on. It polls GitLab
  and starts or stops runner apps. It finds them by name: every app of the
  organisation whose name starts with `RUNNER_APP_PREFIX` is part of the pool.
- **Network Group**. A private network that Clever Cloud sets up between the
  apps linked to it, at no extra cost. The dispatcher reads each runner's job
  count through it, so the runner apps need no public address and have none.

### Why one app per runner

On a single app with several instances, Clever Cloud chooses which instance to
remove when scaling down, and it may pick a busy one. With one app per runner,
the dispatcher reads how many jobs each runner is executing and stops exactly
the idle ones. It also limits the damage when Clever Cloud redeploys an app on
its own: only one runner is affected.

### Dispatcher rules

Every `POLL_SECONDS` the dispatcher counts the pending and running jobs of the
GitLab group that carry the runner tag, and reads the job count of each started
runner from its `/metrics` endpoint, through the Network Group. It then applies
these rules:

| Situation | Action |
|---|---|
| Fewer started runners than needed | Start stopped runner apps, just enough of them |
| More started runners than needed | Stop the surplus runners that have been idle for `IDLE_STOP_SECONDS` |
| Jobs are waiting | No runner is stopped: an idle runner is about to take one |
| A runner is executing a job | Never stopped, even when it is surplus |
| A runner's job count cannot be read (starting, overloaded) | Treated as busy, never stopped |
| A started runner stays unreadable for `UNREACHABLE_SECONDS` | Still never stopped, but no longer counted as started: another runner is started for the jobs it does not take |
| A start order fails | The other starts are still sent, and that app is tried last from then on |
| GitLab or Clever Cloud does not answer | Nothing. It never stops anything on missing information |

The number of runners needed is `ceil(active jobs / JOBS_PER_RUNNER)`, capped by
the pool size.

Measured on this setup: a stopped runner app is ready about 20 seconds after
the start order. With a 30-second poll, a job arriving on a stopped pool waits
under a minute.

## Using the runners in a project

Add the runner tag to the jobs that should run on Clever Cloud:

```yaml
build:
  tags: [clever]
  image: node:24
  script:
    - npm ci
    - npm test
```

Things to know:

- A job must carry **only** tags the runner has. A job tagged `[clever, gpu]`
  is not picked up, and the dispatcher ignores it.
- `image:` works as usual. Privileged mode is off, so `docker:dind` services
  do not work.
- `cache:` is stored in a Cellar (S3) bucket shared by all runners.
- A job that prints nothing for 2 hours is cut (see `DOCKER_SHIM_IDLE_TIMEOUT`).
- Memory is shared by the jobs of a runner. Two heavy builds on one runner can
  exhaust it; the symptom is a job that stops with `exit code 1` or `137` and
  no error message. Use a larger flavor or set `RUNNER_CONCURRENT=1`.

## Repository layout

| Path | Purpose |
|---|---|
| `runner/Dockerfile` | Runner image, based on a pinned `gitlab/gitlab-runner` version |
| `runner/entrypoint.sh` | Generates `config.toml` from the environment, starts the socket relay and the runner |
| `runner/deploy.sh` | Creates and deploys one runner app |
| `runner/create-pool.sh` | Creates and deploys a pool of N runner apps |
| `dispatcher/src/decide.ts` | Decision rules (pure functions, unit tested) |
| `dispatcher/src/gitlab.ts` | Counts active jobs with one GraphQL query |
| `dispatcher/src/clever.ts` | Clever Cloud API calls and runner metrics reading |
| `dispatcher/src/config.ts` | Reads and checks the settings (unit tested) |
| `dispatcher/src/main.ts` | Polling loop and status endpoint |

Both kinds of app are deployed from this repository. Each app selects its
folder with the Clever Cloud variable `APP_FOLDER` (`runner` or `dispatcher`).

## Setup

Prerequisites: the `clever` CLI, logged in (`clever login`), and the Owner
role on the GitLab group.

### 1. Network Group

Create the private network the dispatcher and the runners will share. The
`ng` commands of the CLI are behind a feature flag; the Clever Cloud console
offers the same actions.

```sh
clever features enable ng
clever ng create gitlab-runners --org "my-org"
clever ng --org "my-org"        # shows its id, ng_..., needed by the dispatcher
```

### 2. Runner apps

1. In GitLab, open the group, then Build > Runners > New group runner. Give it
   the tag `clever`, leave "Run untagged jobs" off, and copy the `glrt-...`
   authentication token. One token serves the whole pool.
2. Put the settings shared by all runners in a configuration add-on, so
   that changing the token later is a single edit instead of one per app:

   ```sh
   clever addon create config-provider gitlab-runner-config --org "my-org" --yes
   clever config-provider set gitlab-runner-config RUNNER_CONCURRENT 2
   clever config-provider set gitlab-runner-config CACHE_S3_BUCKET my-cache-bucket   # optional
   ```

   Set `RUNNER_TOKEN` on the add-on from the Clever Cloud console, so the
   token stays out of your shell history.
3. Create and deploy as many runner apps as the pool should hold, here 4,
   named `gitlab-runner-1` to `gitlab-runner-4`:

   ```sh
   CLEVER_ORG="my-org" NETWORK_GROUP="gitlab-runners" \
     CONFIG_ADDON="gitlab-runner-config" CACHE_ADDON="my-cellar" \
     ./runner/create-pool.sh 4
   ```

   Each app is linked to the Network Group and loses its public domain: on
   the port of its metrics, GitLab Runner also serves the URL of every running
   job and Go profiling, and it has no setting to turn them off.

   `CACHE_ADDON` is optional: it links an existing Cellar add-on, which
   provides the three `CELLAR_ADDON_*` variables. Create the bucket named in
   `CACHE_S3_BUCKET` yourself. Do not set `CACHE_S3_BUCKET` without linking a
   Cellar add-on: the runner then refuses to start.

   To grow the pool later, deploy one more app with the next number. To
   shrink it, delete an app. The dispatcher picks up the change at its next
   poll.

   ```sh
   CLEVER_ORG="my-org" NETWORK_GROUP="gitlab-runners" \
     CONFIG_ADDON="gitlab-runner-config" CACHE_ADDON="my-cellar" \
     APP_NAME="gitlab-runner-5" ./runner/deploy.sh
   ```

Keep each runner app at exactly one instance: the dispatcher reads one job
count per app.

Use a dedicated Clever Cloud organisation if you can, and create the
dispatcher's API token (next section) from an account that belongs to that
organisation only. The token has the rights of its account, so this is what
keeps the dispatcher away from your other apps.

To change a shared setting, for example the runner token, edit the add-on and
restart the runners. A runner reads its settings when it starts, so stopped
runners need nothing; stop the started ones while they are idle and the
dispatcher starts them again when jobs arrive.

Runner settings, from the configuration add-on or set on each app:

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

### 3. Dispatcher app

1. Create a GitLab group access token: role Reporter, scope `read_api` only.
2. Create a Clever Cloud API token. It belongs to the account logged in to
   the CLI, and the command asks for its password:

   ```sh
   clever tokens create gitlab-dispatcher
   ```

3. Create the app, link it to the Network Group and set its variables. Give
   it a name that does not start with `RUNNER_APP_PREFIX`:

   ```sh
   clever create --type node gitlab-dispatcher --org "my-org" --alias dispatcher
   clever scale --alias dispatcher --flavor nano
   clever env set --alias dispatcher APP_FOLDER dispatcher
   clever env set --alias dispatcher GITLAB_GROUP my-group
   clever env set --alias dispatcher RUNNER_ORG_ID orga_...
   clever env set --alias dispatcher RUNNER_NETWORK_GROUP_ID ng_...
   clever ng link app_... gitlab-runners --org "my-org"   # the dispatcher's app id
   ```

   Set the two tokens in the Clever Cloud console rather than on the command
   line, so they stay out of your shell history.
4. Deploy with `clever deploy --alias dispatcher`.

Dispatcher variables:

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
invalid one, naming the variable: a Network Group given by its label, a duration or a count that is not a whole
number of at least 1, `DRY_RUN` or `VERBOSE` set to anything but `true` or
`false`, a URL that is not http(s). A blank variable counts as unset.

The dispatcher has no dependencies and no build step: Node 24 runs the
TypeScript sources directly.

### Cache clean-up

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

## Operating it

**Check what the dispatcher sees.** Its root URL returns the last observation
and decisions as JSON:

```sh
curl https://<dispatcher-app>.cleverapps.io/
```

```json
{
  "at": "2026-11-24T16:30:00.000Z",
  "jobs": { "pending": 0, "running": 1 },
  "runners": [
    { "id": "app_aaa", "name": "gitlab-runner-1", "up": true, "state": "SHOULD_BE_UP", "runningJobs": 1, "idleSince": null, "unreachableSince": null, "startFailed": false },
    { "id": "app_bbb", "name": "gitlab-runner-2", "up": true, "state": "SHOULD_BE_UP", "runningJobs": 0, "idleSince": 1795537500000, "unreachableSince": null, "startFailed": false },
    { "id": "app_ccc", "name": "gitlab-runner-3", "up": false, "state": "SHOULD_BE_DOWN", "runningJobs": null, "idleSince": null, "unreachableSince": null, "startFailed": false }
  ],
  "actions": [],
  "dryRun": false
}
```

`idleSince` and `unreachableSince` are timestamps in milliseconds.
`unreachableSince` is set while a started runner's job count cannot be read,
`startFailed` when the last start order sent for that app failed. An `error`
field appears when the last poll, or one of its orders, failed.

**Read the logs.**

```sh
clever logs --alias dispatcher        # state changes, actions taken and errors
clever logs --alias gitlab-runner-1   # runner and job activity
```

**Read a runner's metrics by hand.** They are reachable from the apps of the
Network Group only, for example from the dispatcher's instance, while the
runner is started. Write the two ids with hyphens instead of underscores:

```sh
clever ssh --alias dispatcher
curl http://app-<runner-app-id>.m.ng-<network-group-id>.cc-ng.cloud:8080/metrics
```

**Switch the dispatcher on or off.**

```sh
clever env set --alias dispatcher DRY_RUN true    # observe only
clever env rm  --alias dispatcher DRY_RUN         # act for real
clever restart --alias dispatcher
```

**Drive a runner by hand** (for example with the dispatcher in `DRY_RUN`):

```sh
clever restart --alias gitlab-runner-1   # start
clever stop    --alias gitlab-runner-1
```

**Deploy a change.** Deploying or restarting a runner app, or changing its
flavor, replaces its instance and kills the jobs running on it. Do it when the
runner is idle.

```sh
clever deploy --alias gitlab-runner-1
clever deploy --alias dispatcher
```

After a deployment, the old and the new instance coexist for 30 to 90 seconds.
For a runner, both can take jobs during that time; the `system ID` on the
second line of a job log tells which instance ran it.

**Run the dispatcher tests.**

```sh
cd dispatcher && npm test
```

## Why there is a relay in front of the Docker socket

The Docker socket exposed by Clever Cloud closes an attached stream about half
a second after the client closes its input, as soon as the output goes quiet.
GitLab Runner always closes its input once the job script is sent, so any step
silent for more than half a second (a `git fetch` is enough) failed with
`ERROR: Job failed: exit code 1` and no other message.

`runner/entrypoint.sh` therefore starts a `socat` relay that hides the input
close from Clever Cloud's socket, and the runner talks to Docker through it.
Removing the relay brings the failure back.

## Limitations

- **Jobs can reach the instance they run on.** The Docker socket gives jobs
  control of their runner's instance, and the jobs of one runner share it.
  Only run trusted projects.
- **No privileged containers**, so no Docker-in-Docker. Clever Cloud does start
  privileged containers when user namespace remapping is bypassed
  (`--userns=host`), but this project does not enable it.
- **A job can be killed when its runner is stopped.** A job that arrives and
  is picked up in the one or two seconds between the poll and the stop order
  dies with the runner. GitLab keeps showing it as running until its timeout;
  cancel and retry it. The
  runner is also killed without a grace period when Clever Cloud replaces an
  instance (deployment, flavor change, or a redeployment Clever Cloud decides
  on its own when an instance stops answering).
- **A pending job that no runner takes keeps the started runners on.** While
  a job for the pool stays pending (paused runner, wrong runner token, project
  where the group runner is disabled), no runner is stopped. Cancel the job.
- **A runner that stops answering is never stopped by the dispatcher.** It
  may be running jobs. The dispatcher starts another runner in its place and
  shows `unreachable=1` in its log; stopping or repairing the app is up to you.
- **The dispatcher status is public.** Its status URL is open and gives job
  counts, app names and app ids, no secret.
- **Every member of the Network Group reaches the runners' port.** That port
  also serves the URL of every running job and Go profiling. Link only the
  dispatcher and the runner apps to the group.
- **Tokens expire.** The GitLab group access token and the Clever Cloud API
  token both have an expiry date. When one expires, the dispatcher reports an
  error and stops acting; stopped runners then stay stopped.
- **The Clever Cloud API token has the rights of the account that created it.**
  It lives only in the dispatcher app, which runs no CI job.
- **Some jobs are not counted.** The dispatcher reads at most 10 running and
  10 pending pipelines per project, whatever runner their jobs target, and 50
  active jobs per pipeline. In a project with more pipelines than that at the
  same time, it can miss jobs meant for this pool and start too few runners.
  Jobs in child pipelines (`trigger: include:`) are never counted.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Job stays pending, all runners stopped | Dispatcher in `DRY_RUN`, token expired, or job tags do not match. Check the status URL |
| Status shows `Your CPU quota has been hit` | The Clever Cloud organisation refuses to start more instances (quota, or no payment method). The dispatcher retries at each poll |
| Status shows an empty `runners` list | No app name starts with `RUNNER_APP_PREFIX`, or the API token cannot see the organisation |
| Job stays pending, runners started | Tag mismatch, or every runner is full and the whole pool is started |
| Job stays pending, a runner is started and idle | `RUNNER_TOKEN` is the token of another GitLab runner (other tags), or is malformed: the runner logs then show `403` |
| `Job failed: exit code 1` right after "Created fresh repository" | The job ran without the socket relay (old instance or image) |
| Job stops silently during a heavy build, `exit code 1` or `137` | Out of memory on the runner. Larger flavor or `RUNNER_CONCURRENT=1` |
| An idle runner is never stopped | A job for the pool stays pending, or the runner's metrics cannot be read, so it is treated as busy. Check `jobs` and `runningJobs` in the status URL |
| Dispatcher log line ends with `unreachable=1` | A started runner has not answered on `/metrics` for `UNREACHABLE_SECONDS`: failed deployment, crash or overloaded instance. Check that app's logs |
| Every started runner shows `runningJobs: null` and is never stopped | The dispatcher or the runner apps are not linked to the Network Group, or `RUNNER_NETWORK_GROUP_ID` is the id of another group |
| Dispatcher does not start, log shows `configuration error` | A variable is missing or invalid; the message names it |
| Cache never restored | `CACHE_S3_BUCKET` unset, or the app was not restarted after setting the Cellar variables |
| Dispatcher status shows `Clever API ... HTTP 401` | Clever Cloud API token expired or revoked |

## License

[Apache License 2.0](LICENSE).
