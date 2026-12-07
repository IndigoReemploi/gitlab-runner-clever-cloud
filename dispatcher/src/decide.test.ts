import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, matchesRunner, parseRunningJobs, wantedRunners, type JobCounts, type RunnerApp, type Settings } from './decide.ts';

const settings: Settings = { jobsPerRunner: 2, idleStopMs: 300_000, unreachableMs: 180_000 };
const NOW = 1_000_000;

const app = (id: string, fields: Partial<RunnerApp>): RunnerApp => ({
  id,
  up: true,
  runningJobs: null,
  idleSince: null,
  unreachableSince: null,
  startFailed: false,
  failedDeploymentAt: null,
  ...fields,
});
const stopped = (id: string) => app(id, { up: false });
const failedStart = (id: string) => app(id, { up: false, startFailed: true });
/** Started for Clever Cloud, without an instance: its deployment failed `agoMs` ago. */
const failedDeployment = (id: string, agoMs: number) => app(id, { failedDeploymentAt: NOW - agoMs });
/** Started, job count unknown for `forMs`. */
const unreachable = (id: string, forMs: number) => app(id, { unreachableSince: NOW - forMs });
const starting = (id: string) => unreachable(id, 10_000);
const busy = (id: string, jobs = 1) => app(id, { runningJobs: jobs });
const idle = (id: string, forMs: number) => app(id, { runningJobs: 0, idleSince: NOW - forMs });

/** decide() at NOW with the settings above; a job count left out is 0. */
const decideWith = (jobs: Partial<JobCounts>, apps: RunnerApp[]) =>
  decide({ pending: 0, running: 0, ...jobs }, apps, NOW, settings);

test('sizing: rounds up, capped by the pool size', () => {
  assert.equal(wantedRunners(0, 4, settings), 0);
  assert.equal(wantedRunners(1, 4, settings), 1);
  assert.equal(wantedRunners(3, 4, settings), 2);
  assert.equal(wantedRunners(4, 4, settings), 2);
  assert.equal(wantedRunners(50, 4, settings), 4);
});

test('jobs pending and everything stopped: starts just enough runners', () => {
  assert.deepEqual(decideWith({ pending: 3 }, [stopped('a'), stopped('b'), stopped('c')]), [
    { type: 'start', appId: 'a' },
    { type: 'start', appId: 'b' },
  ]);
});

test('some runners already started: starts only the missing ones', () => {
  const apps = [stopped('a'), busy('b', 2), stopped('c'), stopped('d')];
  assert.deepEqual(decideWith({ running: 2, pending: 1 }, apps), [{ type: 'start', appId: 'a' }]);
  assert.deepEqual(decideWith({ running: 2, pending: 3 }, apps), [
    { type: 'start', appId: 'a' },
    { type: 'start', appId: 'c' },
  ]);
});

test('more jobs than the pool can take: starts what is left, then nothing', () => {
  assert.deepEqual(decideWith({ running: 2, pending: 50 }, [busy('a', 2), stopped('b')]), [{ type: 'start', appId: 'b' }]);
  assert.deepEqual(decideWith({ running: 4, pending: 50 }, [busy('a', 2), busy('b', 2)]), []);
});

test('a starting runner counts as capacity: no second start', () => {
  assert.deepEqual(decideWith({ pending: 1 }, [starting('a'), stopped('b')]), []);
});

test('after a peak: stops the idle runner, keeps the busy ones', () => {
  const apps = [busy('a'), idle('b', 400_000), busy('c')];
  assert.deepEqual(decideWith({ running: 2 }, apps), [{ type: 'stop', appId: 'b' }]);
});

test('never stops a busy runner, even when it is surplus', () => {
  assert.deepEqual(decideWith({ running: 2 }, [busy('a'), busy('b')]), []);
});

test('never stops a runner that has jobs, whatever its idle timer says', () => {
  const inconsistent = app('a', { runningJobs: 1, idleSince: NOW - 400_000 });
  assert.deepEqual(decideWith({ pending: 0, running: 0 }, [inconsistent]), []);
});

test('an idle runner is kept until the idle delay has passed', () => {
  assert.deepEqual(decideWith({ pending: 0, running: 0 }, [idle('a', 299_000)]), []);
  assert.deepEqual(decideWith({ pending: 0, running: 0 }, [idle('a', 300_000)]), [{ type: 'stop', appId: 'a' }]);
});

test('a runner with an unknown job count is never stopped', () => {
  assert.deepEqual(decideWith({ pending: 0, running: 0 }, [starting('a')]), []);
  assert.deepEqual(decideWith({ pending: 0, running: 0 }, [starting('a'), idle('b', 400_000)]), [{ type: 'stop', appId: 'b' }]);
});

test('a runner unreachable for too long no longer counts as capacity', () => {
  // Before the delay it is a runner that starts; after it, the job it does
  // not take gets another runner.
  assert.deepEqual(decideWith({ pending: 1 }, [unreachable('a', 179_000), stopped('b')]), []);
  assert.deepEqual(decideWith({ pending: 1 }, [unreachable('a', 180_000), stopped('b')]), [{ type: 'start', appId: 'b' }]);
});

test('an unreachable runner is never stopped, and its replacement is kept while needed', () => {
  // 'a' may be running the 2 jobs. 'b', started in its place, is the only
  // usable runner: stopping it as surplus would start it again at the next poll.
  const apps = [unreachable('a', 3_600_000), idle('b', 400_000)];
  assert.deepEqual(decideWith({ running: 2 }, apps), []);
  assert.deepEqual(decideWith({ running: 0 }, apps), [{ type: 'stop', appId: 'b' }]);
});

test('an app whose last start order failed is tried after the others', () => {
  const apps = [failedStart('a'), stopped('b'), stopped('c')];
  assert.deepEqual(decideWith({ pending: 1 }, apps), [{ type: 'start', appId: 'b' }]);
  assert.deepEqual(decideWith({ pending: 6 }, apps), [
    { type: 'start', appId: 'b' },
    { type: 'start', appId: 'c' },
    { type: 'start', appId: 'a' },
  ]);
  // Nothing else left to start: it is tried again.
  assert.deepEqual(decideWith({ pending: 1 }, [failedStart('a')]), [{ type: 'start', appId: 'a' }]);
});

test('a runner whose deployment failed is not capacity: another one is started at once', () => {
  assert.deepEqual(decideWith({ pending: 1 }, [failedDeployment('a', 5_000), stopped('b')]), [{ type: 'start', appId: 'b' }]);
});

test('a failed deployment is tried again after the stopped apps, and not within a minute', () => {
  assert.deepEqual(decideWith({ pending: 3 }, [failedDeployment('a', 60_000), stopped('b')]), [
    { type: 'start', appId: 'b' },
    { type: 'start', appId: 'a' },
  ]);
  assert.deepEqual(decideWith({ pending: 1 }, [failedDeployment('a', 59_000)]), []);
  assert.deepEqual(decideWith({ pending: 1 }, [failedDeployment('a', 60_000)]), [{ type: 'start', appId: 'a' }]);
});

test('every deployment fails: the apps are tried again in turn', () => {
  // 'a' has just failed again: the order goes to the next app whose failure is old enough.
  const apps = [failedDeployment('a', 15_000), failedDeployment('b', 75_000), failedDeployment('c', 60_000)];
  assert.deepEqual(decideWith({ pending: 1 }, apps), [{ type: 'start', appId: 'b' }]);
});

test('a runner whose deployment failed is left alone when no runner is needed', () => {
  const apps = [failedDeployment('a', 3_600_000), idle('b', 400_000)];
  assert.deepEqual(decideWith({ running: 0 }, apps), [{ type: 'stop', appId: 'b' }]);
  assert.deepEqual(decideWith({ running: 0 }, [failedDeployment('a', 3_600_000)]), []);
});

test('keeps as many idle runners as the active jobs still need', () => {
  // 2 running jobs need 1 runner: of two long-idle runners, only one is stopped.
  const apps = [idle('a', 400_000), idle('b', 400_000)];
  assert.deepEqual(decideWith({ running: 2 }, apps), [{ type: 'stop', appId: 'a' }]);
});

test('never stops a runner while jobs are pending, even a long-idle surplus one', () => {
  // 4 running + 6 pending need 5 runners out of 6: the idle one is about to
  // take pending jobs, stopping it would kill them.
  const apps = [busy('a', 2), busy('b', 2), idle('c', 400_000), idle('d', 10_000), idle('e', 10_000), idle('f', 10_000)];
  assert.deepEqual(decideWith({ running: 4, pending: 6 }, apps), []);
  assert.deepEqual(decideWith({ running: 4, pending: 0 }, apps), [{ type: 'stop', appId: 'c' }]);
});

test('tags: every job tag must be one of the runner tags', () => {
  assert.equal(matchesRunner(['clever'], ['clever']), true);
  assert.equal(matchesRunner([], ['clever']), false);
  assert.equal(matchesRunner(['clever', 'gpu'], ['clever']), false);
  assert.equal(matchesRunner(['clever'], ['clever', 'gpu']), true);
  assert.equal(matchesRunner(['gpu', 'clever'], ['clever', 'gpu']), true);
});

test('metrics: sums the job gauge, null when it is absent', () => {
  const idleMetrics = 'gitlab_runner_concurrent 2\ngitlab_runner_jobs{stage="idle",state="idle"} 0\n';
  const busyMetrics = 'gitlab_runner_jobs{stage="a",state="running"} 1\ngitlab_runner_jobs{stage="b",state="running"} 1\ngitlab_runner_jobs_total{x="y"} 9\n';
  assert.equal(parseRunningJobs(idleMetrics), 0);
  assert.equal(parseRunningJobs(busyMetrics), 2);
  assert.equal(parseRunningJobs('go_goroutines 12\n'), null);
  assert.equal(parseRunningJobs(''), null);
});

test('metrics: null when a gauge value cannot be read', () => {
  const metrics = 'gitlab_runner_jobs{stage="idle",state="idle"} 0\ngitlab_runner_jobs{stage="a",state="running"} oops\n';
  assert.equal(parseRunningJobs(metrics), null);
});
