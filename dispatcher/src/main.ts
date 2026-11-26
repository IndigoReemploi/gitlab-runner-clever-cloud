// Entry point: reads the configuration from the environment, polls GitLab and
// Clever Cloud forever, and serves the last observation as JSON.

import { createServer } from 'node:http';
import { decide, type Action, type JobCounts, type RunnerApp, type Settings } from './decide.ts';
import { countActiveJobs, type GitlabConfig } from './gitlab.ts';
import * as clever from './clever.ts';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing environment variable: ${name}`);
  return value;
}
// An unset, non-numeric or zero value gives the fallback.
const int = (name: string, fallback: number) => Number.parseInt(process.env[name] ?? '', 10) || fallback;
const list = (value: string) => value.split(',').map((v) => v.trim()).filter(Boolean);

const gitlabConfig: GitlabConfig = {
  url: process.env.GITLAB_URL ?? 'https://gitlab.com',
  token: required('GITLAB_TOKEN'),
  group: required('GITLAB_GROUP'),
  runnerTags: list(process.env.RUNNER_TAGS ?? 'clever'),
};
const cleverConfig: clever.CleverConfig = {
  apiUrl: process.env.CLEVER_API_URL ?? 'https://api-bridge.clever-cloud.com',
  token: process.env.CC_API_TOKEN ?? required('CLEVER_API_TOKEN'),
  orgId: required('RUNNER_ORG_ID'),
};
// One Clever Cloud app per runner. The pool is every app of the organisation
// whose name starts with this prefix, rediscovered at each poll.
const appPrefix = process.env.RUNNER_APP_PREFIX ?? 'gitlab-runner-';
const settings: Settings = {
  // Must stay equal to RUNNER_CONCURRENT of the runner apps.
  jobsPerRunner: int('JOBS_PER_RUNNER', 2),
  idleStopMs: int('IDLE_STOP_SECONDS', 300) * 1000,
};
const pollMs = int('POLL_SECONDS', 30) * 1000;
const dryRun = process.env.DRY_RUN === 'true';
const verbose = process.env.VERBOSE === 'true';

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

type ObservedRunner = RunnerApp & { name: string; state: string };

// App id -> since when (ms since epoch) the runner has been seen idle. Kept in
// memory only: a dispatcher restart gives every idle runner a new full delay.
const idleSinceByApp = new Map<string, number>();
let lastSummary = '';
let status: Record<string, unknown> = { state: 'starting' };

async function poll(): Promise<void> {
  // If GitLab or Clever Cloud does not answer, these calls throw and the poll
  // ends here: nothing is decided, and above all nothing is stopped, on
  // missing information.
  const jobs = await countActiveJobs(gitlabConfig);
  const now = Date.now();
  const apps = await clever.listRunnerApps(cleverConfig, appPrefix);
  const runners = await Promise.all(apps.map((app) => observe(app, now)));
  forgetRemovedApps(runners);

  const actions = decide(jobs, runners, now, settings);
  // Served as is: the field names of these objects are the status format.
  status = { at: new Date(now).toISOString(), jobs, runners, actions, dryRun };
  logSummary(jobs, runners);

  // A failed call throws: the actions left are dropped, and decided again at
  // the next poll.
  const nameOf = (appId: string) => runners.find((runner) => runner.id === appId)?.name ?? appId;
  for (const action of actions) await apply(action, nameOf(action.appId));
}

async function observe(app: clever.RunnerAppInfo, now: number): Promise<ObservedRunner> {
  const runningJobs = app.up ? await clever.runningJobs(app.host) : null;
  const idleSince = trackIdle(app.id, app.up && runningJobs === 0, now);
  return { id: app.id, name: app.name, up: app.up, state: app.state, runningJobs, idleSince };
}

/**
 * Returns since when the app has been idle, null when it is not. The period
 * starts the first time the runner is seen idle and ends at any poll that
 * does not see it idle (busy, stopped, or job count unknown).
 */
function trackIdle(appId: string, idle: boolean, now: number): number | null {
  if (!idle) idleSinceByApp.delete(appId);
  else if (!idleSinceByApp.has(appId)) idleSinceByApp.set(appId, now);
  return idleSinceByApp.get(appId) ?? null;
}

/** Apps that left the pool (deleted or renamed) no longer need their idle period. */
function forgetRemovedApps(pool: ObservedRunner[]): void {
  for (const appId of idleSinceByApp.keys()) {
    if (!pool.some((runner) => runner.id === appId)) idleSinceByApp.delete(appId);
  }
}

/**
 * Logs one line whenever the observation changes, so quiet periods stay
 * quiet. VERBOSE=true logs every poll.
 */
function logSummary(jobs: JobCounts, runners: ObservedRunner[]): void {
  const up = runners.filter((runner) => runner.up);
  // An unknown job count (null) counts as busy, as it does in decide().
  const busy = up.filter((runner) => runner.runningJobs !== 0).length;
  const summary = `jobs pending=${jobs.pending} running=${jobs.running}, runners up=${up.length}/${runners.length} busy=${busy}`;
  if (verbose || summary !== lastSummary) log(summary);
  lastSummary = summary;
}

async function apply(action: Action, appName: string): Promise<void> {
  log(`${dryRun ? '[dry-run] ' : ''}${action.type} ${appName}`);
  if (dryRun) return;
  if (action.type === 'start') {
    await clever.start(cleverConfig, action.appId);
  } else {
    await clever.stop(cleverConfig, action.appId);
    // Should Clever Cloud still report the app as started at the next poll,
    // it gets a new idle delay instead of a second stop order.
    idleSinceByApp.delete(action.appId);
  }
}

async function pollForever(): Promise<void> {
  for (;;) {
    try {
      await poll();
    } catch (err) {
      // The status keeps the last successful observation next to the error.
      status = { ...status, error: String(err), errorAt: new Date().toISOString() };
      log(`error: ${err}`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

// Clever Cloud requires an HTTP service on 8080; it exposes the last known state.
createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(status));
}).listen(Number(process.env.PORT ?? 8080), '0.0.0.0');

log(`dispatcher started: group ${gitlabConfig.group}, tags ${gitlabConfig.runnerTags.join(',')}, runner apps "${appPrefix}*", ${JSON.stringify(settings)}, dryRun=${dryRun}`);
void pollForever();
