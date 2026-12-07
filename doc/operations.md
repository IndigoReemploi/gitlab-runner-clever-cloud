# Operations

Day-to-day commands, then what to check when something goes wrong. The
commands use the app aliases of the [quickstart](quickstart.md).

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
    { "id": "app_aaa", "name": "gitlab-runner-1", "up": true, "state": "SHOULD_BE_UP", "runningJobs": 1, "idleSince": null, "unreachableSince": null, "startFailed": false, "failedDeploymentAt": null },
    { "id": "app_bbb", "name": "gitlab-runner-2", "up": true, "state": "SHOULD_BE_UP", "runningJobs": 0, "idleSince": 1795537500000, "unreachableSince": null, "startFailed": false, "failedDeploymentAt": null },
    { "id": "app_ccc", "name": "gitlab-runner-3", "up": false, "state": "SHOULD_BE_DOWN", "runningJobs": null, "idleSince": null, "unreachableSince": null, "startFailed": false, "failedDeploymentAt": null }
  ],
  "actions": [],
  "dryRun": false
}
```

`idleSince`, `unreachableSince` and `failedDeploymentAt` are timestamps in
milliseconds. `unreachableSince` is set while a started runner's job count
cannot be read, `startFailed` when the last start order sent for that app
failed, `failedDeploymentAt` when the app's last deployment failed and left it
without an instance. An `error` field appears when the last poll, or one of its
orders, failed.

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

**Update the runner version.** Dependabot opens a pull request when a newer
`gitlab/gitlab-runner` tag exists, and the CI checks that the image still
builds. Merging the pull request deploys nothing: deploy each runner app as
above, when it is idle. The default job image (`RUNNER_DEFAULT_IMAGE`,
`alpine:3.21`) is not followed by Dependabot.

**Run the dispatcher tests.**

```sh
cd dispatcher && npm test
npm run coverage      # the same tests, with a coverage report
```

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
| Dispatcher log line ends with `unreachable=1` | A started runner has not answered on `/metrics` for `UNREACHABLE_SECONDS`: crash or overloaded instance. Check that app's logs |
| Dispatcher log line ends with `failed=1` | A runner's last deployment failed and nothing runs on that app. The dispatcher deploys it again when a runner is needed; if it keeps failing, read the deployment logs of that app (`clever logs --alias <app> --deployment-id <id>`, ids in `clever activity`) |
| Every started runner shows `runningJobs: null` and is never stopped | The dispatcher or the runner apps are not linked to the Network Group, or `RUNNER_NETWORK_GROUP_ID` is the id of another group |
| Dispatcher does not start, log shows `configuration error` | A variable is missing or invalid; the message names it |
| Cache never restored | `CACHE_S3_BUCKET` unset, or the app was not restarted after setting the Cellar variables |
| Dispatcher status shows `Clever API ... HTTP 401` | Clever Cloud API token expired or revoked |
