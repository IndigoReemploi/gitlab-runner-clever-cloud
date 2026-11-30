# GitLab runners on Clever Cloud

<p align="center">
  <img src="doc/assets/logo.svg" alt="GitLab runners on Clever Cloud" width="120">
</p>

<p align="center">
  <a href="doc/quickstart.md"><b>Quickstart</b></a> ·
  <a href="doc/configuration.md">Configuration</a> ·
  <a href="doc/operations.md">Operations</a> ·
  <a href="doc/design.md">Design</a>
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

## Documentation

| Document | Content |
|---|---|
| [Quickstart](doc/quickstart.md) | From nothing to a first job, with two runners |
| [Configuration](doc/configuration.md) | Shared settings, cache, pool size, every variable of the runners and of the dispatcher |
| [Operations](doc/operations.md) | Status, logs, deploying a change, troubleshooting |
| [Design](doc/design.md) | Dispatcher rules, and why: one app per runner, no public address, a relay in front of the Docker socket |

## Status

| Part | State |
|---|---|
| Runner app, `docker` executor, Cellar cache | Working, validated with real jobs |
| Dispatcher, first version (one app scaled from 0 to N instances) | Validated with real jobs, then replaced by the pool version. No longer in the code, see the git history |
| Dispatcher, pool version described here (one app per runner) | Validated with real jobs on a 3-runner test pool: cold start, peak, stopping idle runners while others keep working. In use since 2026-11-25 on a pool of 6 runners, flavor L |
| Runner metrics read through a Network Group, runner apps without a public domain | In use since 2026-11-30 on the pool of 6 runners. Checked on a started runner without a public domain: its former address answers 404, the dispatcher reads its job count and stops it once idle |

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

The [design notes](doc/design.md) give the rules the dispatcher applies and
the reasons behind these choices.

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

## Questions and feedback

A question, a step of the quickstart that does not work, a setup this was not
tested on: [open an issue](https://github.com/IndigoReemploi/gitlab-runner-clever-cloud/issues).
Reports from other setups are welcome, whether it worked or not. This is a
proof of concept maintained on a best-effort basis, so an answer can take a
while.

Issues are public. Remove tokens, app ids and organisation names from the logs
and commands you paste.

## License

[Apache License 2.0](LICENSE).
