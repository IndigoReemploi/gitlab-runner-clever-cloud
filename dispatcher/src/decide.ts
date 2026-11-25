// Decision logic, pure: no network call here.
//
// The fleet is a pool of Clever Cloud apps running one runner instance each.
// Because each runner is its own app, the dispatcher can stop exactly the one
// that is idle, which a single multi-instance app does not allow.

export type Settings = {
  jobsPerRunner: number;
  idleStopMs: number;
};

export type RunnerApp = {
  id: string;
  /** false only when the app is stopped. */
  up: boolean;
  /** Jobs running on this runner; null when unknown (starting, unreachable). */
  runningJobs: number | null;
  /** Since when it has been seen up with zero jobs; null otherwise. */
  idleSince: number | null;
};

export type Action = { type: 'start' | 'stop'; appId: string };

export function wantedRunners(activeJobs: number, poolSize: number, s: Settings): number {
  return Math.min(poolSize, Math.ceil(activeJobs / s.jobsPerRunner));
}

export type JobCounts = { pending: number; running: number };

export function decide(jobs: JobCounts, apps: RunnerApp[], now: number, s: Settings): Action[] {
  const wanted = wantedRunners(jobs.pending + jobs.running, apps.length, s);
  const up = apps.filter((a) => a.up);

  if (up.length < wanted) {
    return apps
      .filter((a) => !a.up)
      .slice(0, wanted - up.length)
      .map((a) => ({ type: 'start', appId: a.id }));
  }

  // No stop while jobs are waiting: an idle runner is about to pick one, and
  // a stop order sent at that moment kills the job it has just taken.
  if (jobs.pending > 0) return [];

  // Stop surplus runners, but only those known to be idle for long enough.
  // A runner whose job count is unknown is treated as busy.
  const actions: Action[] = [];
  let surplus = up.length - wanted;
  for (const app of up) {
    if (surplus === 0) break;
    const idleLongEnough = app.idleSince !== null && now - app.idleSince >= s.idleStopMs;
    if (app.runningJobs === 0 && idleLongEnough) {
      actions.push({ type: 'stop', appId: app.id });
      surplus--;
    }
  }
  return actions;
}

/**
 * A job is for the fleet when it has at least one tag and the runner has all
 * of them (GitLab's assignment rule for a runner that does not take untagged
 * jobs).
 */
export function matchesRunner(jobTags: string[], runnerTags: string[]): boolean {
  return jobTags.length > 0 && jobTags.every((t) => runnerTags.includes(t));
}

/** Sums the `gitlab_runner_jobs` gauge of a runner's Prometheus metrics. */
export function parseRunningJobs(metrics: string): number | null {
  let total: number | null = null;
  for (const line of metrics.split('\n')) {
    if (!line.startsWith('gitlab_runner_jobs{')) continue;
    const value = Number(line.slice(line.lastIndexOf(' ') + 1));
    if (Number.isNaN(value)) return null;
    total = (total ?? 0) + value;
  }
  return total;
}
