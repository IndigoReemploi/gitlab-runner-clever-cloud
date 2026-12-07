# Design

The rules the dispatcher applies, and the reasons behind the choices that are
not obvious from the code.

## Dispatcher rules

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
| A runner's deployment fails and leaves it without an instance | No longer counted as started: another runner is started at the next poll. That app is deployed again after the stopped ones, at most once a minute |
| GitLab or Clever Cloud does not answer | Nothing. It never stops anything on missing information |

The number of runners needed is `ceil(active jobs / JOBS_PER_RUNNER)`, capped by
the pool size.

Measured on this setup: a stopped runner app is ready about 20 seconds after
the start order. With a 30-second poll, a job arriving on a stopped pool waits
under a minute.

## Why one app per runner

On a single app with several instances, Clever Cloud chooses which instance to
remove when scaling down, and it may pick a busy one. With one app per runner,
the dispatcher reads how many jobs each runner is executing and stops exactly
the idle ones. It also limits the damage when Clever Cloud redeploys an app on
its own: only one runner is affected.

## Why the runners have no public address

On the port of its metrics, GitLab Runner also serves the URL of every running
job (`/debug/jobs/list`) and Go profiling (`/debug/pprof/`), and has no setting
to turn them off. The dispatcher only needs the job count, so it reads it
through a Network Group, the private network Clever Cloud sets up between the
apps linked to it, and `runner/deploy.sh` removes the public domain of each
runner app.

With the Docker socket mounted, Clever Cloud runs the runner's container
behind a port mapping: port 8080 is the only one the other members of the
group can reach.

## Why there is a relay in front of the Docker socket

The Docker socket exposed by Clever Cloud closes an attached stream about half
a second after the client closes its input, as soon as the output goes quiet.
GitLab Runner always closes its input once the job script is sent, so any step
silent for more than half a second (a `git fetch` is enough) failed with
`ERROR: Job failed: exit code 1` and no other message.

`runner/entrypoint.sh` therefore starts a `socat` relay that hides the input
close from Clever Cloud's socket, and the runner talks to Docker through it.
Removing the relay brings the failure back.

## Repository layout

| Path | Purpose |
|---|---|
| `runner/Dockerfile` | Runner image, based on a pinned `gitlab/gitlab-runner` version |
| `runner/entrypoint.sh` | Generates `config.toml` from the environment, starts the socket relay and the runner |
| `runner/deploy.sh` | Creates and deploys one runner app |
| `runner/create-pool.sh` | Creates and deploys a pool of N runner apps |
| `dispatcher/src/decide.ts` | Decision rules (pure functions, unit tested) |
| `dispatcher/src/gitlab.ts` | Counts active jobs with one GraphQL query (unit tested) |
| `dispatcher/src/clever.ts` | Clever Cloud API calls and runner metrics reading (unit tested) |
| `dispatcher/src/config.ts` | Reads and checks the settings (unit tested) |
| `dispatcher/src/main.ts` | Polling loop and status endpoint (not unit tested) |
| `.github/workflows/dispatcher.yml` | Dispatcher tests, when `dispatcher/` changes |
| `.github/workflows/runner-image.yml` | Runner image build, when `runner/` changes |
| `.github/dependabot.yml` | Weekly pull requests for a newer `gitlab/gitlab-runner` tag and newer workflow actions |

Both kinds of app are deployed from this repository. Each app selects its
folder with the Clever Cloud variable `APP_FOLDER` (`runner` or `dispatcher`).
