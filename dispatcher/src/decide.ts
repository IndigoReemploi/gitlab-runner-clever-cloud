// Pure logic of the dispatcher: no network call and no state, so that every
// rule can be unit tested.
//
// The pool is a set of Clever Cloud apps running one runner instance each.
// Because each runner is its own app, the dispatcher can stop exactly the one
// that is idle, which a single multi-instance app does not allow.

export type Settings = {
  jobsPerRunner: number;
  idleStopMs: number;
  unreachableMs: number;
};

export type JobCounts = { pending: number; running: number };

export type RunnerApp = {
  id: string;
  /** false only when the app is stopped: an app still starting is already up. */
  up: boolean;
  /** Jobs running on this runner; null when unknown (starting, unreachable). */
  runningJobs: number | null;
  /** Since when (ms since epoch) it has been seen up with zero jobs; null otherwise. */
  idleSince: number | null;
  /** Since when (ms since epoch) it has been seen up with an unknown job count; null otherwise. */
  unreachableSince: number | null;
  /** true when the last start order sent for this app failed. */
  startFailed: boolean;
};

export type Action = { type: 'start' | 'stop'; appId: string };

/** Runners needed for the active jobs (pending and running), capped by the pool size. */
export function wantedRunners(activeJobs: number, poolSize: number, settings: Settings): number {
  return Math.min(poolSize, Math.ceil(activeJobs / settings.jobsPerRunner));
}

/** Returns the apps to start or the apps to stop, never both, in the order of `apps`. */
export function decide(jobs: JobCounts, apps: RunnerApp[], now: number, settings: Settings): Action[] {
  const wanted = wantedRunners(jobs.pending + jobs.running, apps.length, settings);
  // The same count serves both branches: a replacement started for an
  // unreachable runner is then not seen as surplus and stopped again.
  const usable = apps.filter((app) => app.up && !isUnreachable(app, now, settings));

  if (usable.length < wanted) {
    return startCandidates(apps)
      .slice(0, wanted - usable.length)
      .map((app) => ({ type: 'start', appId: app.id }));
  }

  // No stop while jobs are pending: an idle runner is about to pick one, and
  // a stop order sent at that moment kills the job it has just taken. This
  // rule comes from a real incident.
  if (jobs.pending > 0) return [];

  const surplus = usable.length - wanted;
  return usable
    .filter((app) => idleLongEnough(app, now, settings))
    .slice(0, surplus)
    .map((app) => ({ type: 'stop', appId: app.id }));
}

/**
 * A started runner whose job count has stayed unknown for longer than a start
 * takes: failed deployment, crashed or overloaded instance. It is still never
 * stopped, since it may be running jobs, but it no longer counts as capacity,
 * so that the jobs it does not take get another runner.
 */
export function isUnreachable(app: RunnerApp, now: number, settings: Settings): boolean {
  return app.unreachableSince !== null && now - app.unreachableSince >= settings.unreachableMs;
}

/**
 * Stopped apps in start order. Those whose last start order failed go last:
 * one app that cannot start must not hold back the others.
 */
function startCandidates(apps: RunnerApp[]): RunnerApp[] {
  const stopped = apps.filter((app) => !app.up);
  return [...stopped.filter((app) => !app.startFailed), ...stopped.filter((app) => app.startFailed)];
}

/** A runner whose job count is unknown is treated as busy, never as idle. */
function idleLongEnough(app: RunnerApp, now: number, settings: Settings): boolean {
  return app.runningJobs === 0 && app.idleSince !== null && now - app.idleSince >= settings.idleStopMs;
}

/**
 * A job is for the pool when it has at least one tag and the runner has all
 * of them (GitLab's assignment rule for a runner that does not take untagged
 * jobs).
 */
export function matchesRunner(jobTags: string[], runnerTags: string[]): boolean {
  return jobTags.length > 0 && jobTags.every((tag) => runnerTags.includes(tag));
}

/**
 * Sums the `gitlab_runner_jobs` gauge of a runner's Prometheus metrics, which
 * has one series per job state and stage. Returns null when the gauge is
 * absent or unreadable: a runner that is ready always exports it, with a
 * series worth 0 when it runs nothing.
 */
export function parseRunningJobs(metrics: string): number | null {
  let total: number | null = null;
  for (const line of metrics.split('\n')) {
    // The brace leaves out other metrics sharing the prefix (gitlab_runner_jobs_total).
    if (!line.startsWith('gitlab_runner_jobs{')) continue;
    const value = Number(line.slice(line.lastIndexOf(' ') + 1));
    if (Number.isNaN(value)) return null;
    total = (total ?? 0) + value;
  }
  return total;
}
