import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide as decideJobs, matchesRunner, parseRunningJobs, wantedRunners, type RunnerApp } from './decide.ts';

const s = { jobsPerRunner: 2, idleStopMs: 300_000 };
const NOW = 1_000_000;
const stopped = (id: string): RunnerApp => ({ id, up: false, runningJobs: null, idleSince: null });
const busy = (id: string, jobs = 1): RunnerApp => ({ id, up: true, runningJobs: jobs, idleSince: null });
const idle = (id: string, forMs: number): RunnerApp => ({ id, up: true, runningJobs: 0, idleSince: NOW - forMs });
// Most cases only depend on the number of running jobs.
const decide = (running: number, apps: RunnerApp[], now: number, settings: typeof s, pending = 0) =>
  decideJobs({ pending, running }, apps, now, settings);
const starting = (id: string): RunnerApp => ({ id, up: true, runningJobs: null, idleSince: null });

test('sizing: rounds up, capped by the pool size', () => {
  assert.equal(wantedRunners(1, 4, s), 1);
  assert.equal(wantedRunners(3, 4, s), 2);
  assert.equal(wantedRunners(50, 4, s), 4);
});

test('jobs waiting and everything stopped: starts just enough runners', () => {
  assert.deepEqual(decide(0, [stopped('a'), stopped('b'), stopped('c')], NOW, s, 3), [
    { type: 'start', appId: 'a' },
    { type: 'start', appId: 'b' },
  ]);
});

test('a starting runner counts as capacity: no second start', () => {
  assert.deepEqual(decide(0, [starting('a'), stopped('b')], NOW, s, 1), []);
});

test('after a peak: stops the idle runner, keeps the busy ones', () => {
  const apps = [busy('a'), idle('b', 400_000), busy('c')];
  assert.deepEqual(decide(2, apps, NOW, s), [{ type: 'stop', appId: 'b' }]);
});

test('never stops a busy runner, even when it is surplus', () => {
  assert.deepEqual(decide(2, [busy('a'), busy('b')], NOW, s), []);
});

test('an idle runner is kept until the idle delay has passed', () => {
  assert.deepEqual(decide(0, [idle('a', 299_000)], NOW, s), []);
  assert.deepEqual(decide(0, [idle('a', 300_000)], NOW, s), [{ type: 'stop', appId: 'a' }]);
});

test('a runner with an unknown job count is never stopped', () => {
  assert.deepEqual(decide(0, [starting('a')], NOW, s), []);
});

test('keeps as many idle runners as the active jobs still need', () => {
  // 2 running jobs need 1 runner: of two long-idle runners, only one is stopped.
  const apps = [idle('a', 400_000), idle('b', 400_000)];
  assert.deepEqual(decide(2, apps, NOW, s), [{ type: 'stop', appId: 'a' }]);
});

test('never stops a runner while jobs are waiting, even a long-idle surplus one', () => {
  // 4 running + 6 pending need 5 runners out of 6: the idle one is about to
  // take pending jobs, stopping it would kill them.
  const apps = [busy('a', 2), busy('b', 2), idle('c', 400_000), idle('d', 10_000), idle('e', 10_000), idle('f', 10_000)];
  assert.deepEqual(decide(4, apps, NOW, s, 6), []);
  assert.deepEqual(decide(4, apps, NOW, s, 0), [{ type: 'stop', appId: 'c' }]);
});

test('tags: every job tag must be one of the runner tags', () => {
  assert.equal(matchesRunner(['clever'], ['clever']), true);
  assert.equal(matchesRunner([], ['clever']), false);
  assert.equal(matchesRunner(['clever', 'gpu'], ['clever']), false);
});

test('metrics: sums the job gauge, null when it is absent', () => {
  const idleMetrics = 'gitlab_runner_concurrent 2\ngitlab_runner_jobs{stage="idle",state="idle"} 0\n';
  const busyMetrics = 'gitlab_runner_jobs{stage="a",state="running"} 1\ngitlab_runner_jobs{stage="b",state="running"} 1\ngitlab_runner_jobs_total{x="y"} 9\n';
  assert.equal(parseRunningJobs(idleMetrics), 0);
  assert.equal(parseRunningJobs(busyMetrics), 2);
  assert.equal(parseRunningJobs('go_goroutines 12\n'), null);
});
