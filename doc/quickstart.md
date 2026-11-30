# Quickstart

From nothing to a GitLab CI job running on Clever Cloud, with a pool of two
runners. Allow about 15 minutes. The [README](../README.md) explains how it
works and its limitations; the other [documents](../README.md#documentation)
cover the settings, the cache and day-to-day operations.

> Run trusted projects only: a job gets control of the instance it runs on.
> See the [limitations](../README.md#limitations).

## What you will set up

```mermaid
flowchart BT
    subgraph gitlab["gitlab.com"]
        jobs["<b>CI jobs</b><br/>with the tag clever"]
    end

    subgraph clever["Clever Cloud"]
        runners["<b>Runner apps</b><br/>gitlab-runner-1 ... N<br/>stopped until needed"]
        dispatcher["<b>Dispatcher</b><br/>one small app, always on"]
    end

    dispatcher -- "(1) counts the waiting and<br/>running jobs, every 30 s" --> jobs
    dispatcher -- "(2) starts runners,<br/>(5) stops the idle ones<br/>(Clever Cloud API)" --> runners
    runners -- "(3) take the jobs,<br/>send back logs and results" --> jobs
    dispatcher -- "(4) reads their job count<br/>(Network Group)" --> runners
```

The numbers follow a job from the moment it is created. The dispatcher sees
it waiting (1) and starts a runner app (2), which takes the job and runs it
(3). The dispatcher keeps reading how many jobs each runner is executing (4)
and stops a runner once it has been idle for 5 minutes (5).

Every arrow starts from Clever Cloud: GitLab never calls the dispatcher or the
runners. The dispatcher reads the runners through a private network, so the
runner apps need no public address.

## Before you start

- A Clever Cloud organisation with a payment method, and the `clever` CLI
  logged in (`clever login`).
- The Owner role on a gitlab.com group.
- This repository, cloned. Run every command below from its root:

```sh
git clone https://github.com/IndigoReemploi/gitlab-runner-clever-cloud.git
cd gitlab-runner-clever-cloud
export CLEVER_ORG="my-org"      # name or id of your Clever Cloud organisation
```

## 1. Create the runner and a token in GitLab

In the GitLab group:

1. Build > Runners > New group runner. Give it the tag `clever` and leave
   "Run untagged jobs" off. Copy the runner authentication token (`glrt-...`):
   one token serves the whole pool.
2. Settings > Access tokens > Add new token. Role Reporter, scope `read_api`
   only. Copy the token.

## 2. Create the private network

The dispatcher reads the runners through a Network Group, so the runners need
no public address. The `ng` commands of the CLI are behind a feature flag; the
Clever Cloud console offers the same actions.

```sh
clever features enable ng
clever ng create gitlab-runners --org "$CLEVER_ORG"
```

## 3. Deploy two runners

`read -rs` waits for you to paste the token and keeps it out of the shell
history.

```sh
read -rs RUNNER_TOKEN && export RUNNER_TOKEN      # paste the glrt- token, then Enter
NETWORK_GROUP="gitlab-runners" ./runner/create-pool.sh 2
```

This creates the Docker apps `gitlab-runner-1` and `gitlab-runner-2` (flavor
L), links them to the Network Group, removes their public domain, builds the
image and starts them. They stay started, and billed, until the dispatcher of
the next step stops them.

## 4. Deploy the dispatcher

Create a Clever Cloud API token, then the app. The first command asks for your
Clever Cloud password and prints the token: copy it. The token has the rights
of the account logged in to the CLI.

```sh
clever tokens create gitlab-dispatcher
clever create --type node gitlab-dispatcher --org "$CLEVER_ORG" --alias dispatcher
clever scale --alias dispatcher --flavor nano
```

Read the three ids the dispatcher needs, and check that all three are printed:

```sh
ng_id=$(clever ng get gitlab-runners --org "$CLEVER_ORG" --format json | sed -n 's/.*"id": *"\(ng_[^"]*\)".*/\1/p' | head -1)
app_id=$(clever status --alias dispatcher --format json | sed -n 's/.*"id": *"\(app_[^"]*\)".*/\1/p')
org_id=$(sed -n 's/.*"org_id": *"\(orga_[^"]*\)".*/\1/p' .clever.json | head -1)
echo "$ng_id $app_id $org_id"      # ng_... app_... orga_...
```

Link the dispatcher to the Network Group and set its variables. `GITLAB_GROUP`
is the full path of the group, as in its URL.

```sh
clever ng link "$app_id" gitlab-runners --org "$CLEVER_ORG"
clever env set --alias dispatcher APP_FOLDER dispatcher
clever env set --alias dispatcher GITLAB_GROUP "my-group"
clever env set --alias dispatcher RUNNER_ORG_ID "$org_id"
clever env set --alias dispatcher RUNNER_NETWORK_GROUP_ID "$ng_id"
read -rs GITLAB_TOKEN && clever env set --alias dispatcher GITLAB_TOKEN "$GITLAB_TOKEN"     # the read_api token
read -rs CC_API_TOKEN && clever env set --alias dispatcher CC_API_TOKEN "$CC_API_TOKEN"     # the Clever Cloud API token
clever deploy --alias dispatcher
```

With no job to run, the dispatcher stops both runners five minutes later.
From then on a stopped runner costs nothing, and only the dispatcher (flavor
nano) stays on.

## 5. Run a job

Add a job with the `clever` tag to the `.gitlab-ci.yml` of a project of the
group, and push:

```yaml
hello:
  tags: [clever]
  image: alpine:3.21
  script:
    - echo "Hello from Clever Cloud"
```

Follow what the dispatcher does:

```sh
clever logs --alias dispatcher
```

Each line starts with its time, left out here:

```
jobs pending=1 running=0, runners up=0/2 busy=0
start gitlab-runner-1
jobs pending=1 running=0, runners up=1/2 busy=1
jobs pending=0 running=1, runners up=1/2 busy=1
jobs pending=0 running=0, runners up=1/2 busy=0
stop gitlab-runner-1
jobs pending=0 running=0, runners up=0/2 busy=0
```

The job starts under a minute after the push, and the runner is stopped five
minutes after its last job. The dispatcher also serves what it sees as JSON:

```sh
curl "https://$(clever domain --alias dispatcher | tr -d ' /')/"
```

## If it does not work

| Symptom | Check |
|---|---|
| The job stays pending and the log shows no `start` line | The job carries the `clever` tag and no other, and the project belongs to `GITLAB_GROUP` |
| The log shows `configuration error` | The message names the variable that is missing or invalid |
| The runners start but are never stopped, and the status shows `runningJobs: null` | The dispatcher and the runner apps are all linked to the Network Group: `clever ng get gitlab-runners --org "$CLEVER_ORG"` |
| The status shows `Your CPU quota has been hit` | The organisation has a payment method |

More cases are in the [troubleshooting](operations.md#troubleshooting)
table. If none matches, [open an issue](https://github.com/IndigoReemploi/gitlab-runner-clever-cloud/issues),
without the tokens and ids of your setup: issues are public.

## Next steps

- [Shared settings and cache](configuration.md#shared-settings-and-cache): one
  configuration add-on for all the runners, and a Cellar cache.
- [Pool size](configuration.md#pool-size): add or remove runners.
- [Dispatcher settings](configuration.md#dispatcher-settings): idle delay, polling
  interval, jobs per runner.
- [Limitations](../README.md#limitations), in the README, to read before relying on it.
