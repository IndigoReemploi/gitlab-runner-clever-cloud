// Entry point: loads the settings, polls GitLab and Clever Cloud forever, and
// serves the last observation as JSON.

import { createServer } from 'node:http';
import { loadConfig, type Config } from './config.ts';
import { decide, isUnreachable, type Action, type JobCounts, type RunnerApp } from './decide.ts';
import { countActiveJobs } from './gitlab.ts';
import * as clever from './clever.ts';

const config = loadConfigOrExit();

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

type ObservedRunner = RunnerApp & { name: string; state: string };

// What the dispatcher remembers about each app, by app id. Kept in memory
// only: a dispatcher restart gives every idle or unreachable runner a new full
// delay, and forgets which start orders failed.
const idleSinceByApp = new Map<string, number>();
const unreachableSinceByApp = new Map<string, number>();
const failedStarts = new Set<string>();
let lastSummary = '';
let status: Record<string, unknown> = { state: 'starting' };

function loadConfigOrExit(): Config {
  try {
    return loadConfig(process.env);
  } catch (err) {
    console.error(`configuration error: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}

async function poll(): Promise<void> {
  // If GitLab or Clever Cloud does not answer, these calls throw and the poll
  // ends here: nothing is decided, and above all nothing is stopped, on
  // missing information.
  const jobs = await countActiveJobs(config.gitlab);
  const now = Date.now();
  const apps = await clever.listRunnerApps(config.clever, config.appPrefix);
  const runners = await Promise.all(apps.map((app) => observe(app, now)));
  forgetRemovedApps(runners);

  const actions = decide(jobs, runners, now, config.settings);
  // Served as is: the field names of these objects are the status format.
  status = { at: new Date(now).toISOString(), jobs, runners, actions, dryRun: config.dryRun };
  logSummary(jobs, runners, now);

  const nameOf = (appId: string) => runners.find((runner) => runner.id === appId)?.name ?? appId;
  for (const action of actions) {
    const sent = await apply(action, nameOf(action.appId));
    // A failed start does not hold back the other starts: a late start is
    // harmless. After a failed stop, the stops left wait for the next poll: by
    // the time a call has failed, the observation they rely on may be stale.
    if (!sent && action.type === 'stop') break;
  }
}

async function observe(app: clever.RunnerAppInfo, now: number): Promise<ObservedRunner> {
  const runningJobs = app.up ? await clever.runningJobs(config.clever, app.id) : null;
  // Only a started app that does not answer can be a failed deployment.
  const failedDeploymentAt = app.up && runningJobs === null ? await failedDeploymentDate(app) : null;
  // Once the app is seen started, what happened to its last start order no
  // longer matters.
  if (app.up) failedStarts.delete(app.id);
  return {
    id: app.id,
    name: app.name,
    up: app.up,
    state: app.state,
    runningJobs,
    idleSince: trackSince(idleSinceByApp, app.id, app.up && runningJobs === 0, now),
    // A failed deployment is a known state, handled on its own: it is not an
    // instance that stopped answering.
    unreachableSince: trackSince(unreachableSinceByApp, app.id, app.up && runningJobs === null && failedDeploymentAt === null, now),
    startFailed: failedStarts.has(app.id),
    failedDeploymentAt,
  };
}

/**
 * When the deployments cannot be read, the app is taken for a runner that is
 * starting, as it was before this check existed: the poll goes on.
 */
async function failedDeploymentDate(app: clever.RunnerAppInfo): Promise<number | null> {
  try {
    return await clever.failedDeploymentDate(config.clever, app.id);
  } catch (err) {
    log(`error: deployments of ${app.name}: ${err}`);
    return null;
  }
}

/**
 * Returns since when `holds` has been true for the app, null when it is not
 * true now. The period starts at the first poll that sees it true and ends at
 * the first poll that does not.
 */
function trackSince(sinceByApp: Map<string, number>, appId: string, holds: boolean, now: number): number | null {
  if (!holds) sinceByApp.delete(appId);
  else if (!sinceByApp.has(appId)) sinceByApp.set(appId, now);
  return sinceByApp.get(appId) ?? null;
}

/** Apps that left the pool (deleted or renamed) no longer need to be remembered. */
function forgetRemovedApps(pool: ObservedRunner[]): void {
  const inPool = new Set(pool.map((runner) => runner.id));
  for (const remembered of [idleSinceByApp, unreachableSinceByApp, failedStarts]) {
    for (const appId of remembered.keys()) {
      if (!inPool.has(appId)) remembered.delete(appId);
    }
  }
}

/**
 * Logs one line whenever the observation changes, so quiet periods stay
 * quiet. VERBOSE=true logs every poll.
 */
function logSummary(jobs: JobCounts, runners: ObservedRunner[], now: number): void {
  const up = runners.filter((runner) => runner.up);
  // An unknown job count (null) counts as busy, as it does in decide().
  const busy = up.filter((runner) => runner.runningJobs !== 0).length;
  const unreachable = up.filter((runner) => isUnreachable(runner, now, config.settings)).length;
  let summary = `jobs pending=${jobs.pending} running=${jobs.running}, runners up=${up.length}/${runners.length} busy=${busy}`;
  // Shown only when there is one: it is a runner that needs a human.
  if (unreachable > 0) summary += ` unreachable=${unreachable}`;
  // Started for Clever Cloud, but their deployment failed: nothing runs. They
  // are deployed again when a runner is needed.
  const failed = up.filter((runner) => runner.failedDeploymentAt !== null).length;
  if (failed > 0) summary += ` failed=${failed}`;
  if (config.verbose || summary !== lastSummary) log(summary);
  lastSummary = summary;
}

/**
 * Sends one order to Clever Cloud. A failure is reported, not thrown: returns
 * false, and the decision is taken again at the next poll.
 */
async function apply(action: Action, appName: string): Promise<boolean> {
  log(`${config.dryRun ? '[dry-run] ' : ''}${action.type} ${appName}`);
  if (config.dryRun) return true;
  try {
    if (action.type === 'start') {
      await clever.start(config.clever, action.appId);
    } else {
      await clever.stop(config.clever, action.appId);
      // Should Clever Cloud still report the app as started at the next poll,
      // it gets a new idle delay instead of a second stop order.
      idleSinceByApp.delete(action.appId);
    }
    return true;
  } catch (err) {
    if (action.type === 'start') failedStarts.add(action.appId);
    reportError(err);
    return false;
  }
}

/** The status keeps the last successful observation next to the error. */
function reportError(err: unknown): void {
  status = { ...status, error: String(err), errorAt: new Date().toISOString() };
  log(`error: ${err}`);
}

async function pollForever(): Promise<void> {
  for (;;) {
    try {
      await poll();
    } catch (err) {
      reportError(err);
    }
    await new Promise((resolve) => setTimeout(resolve, config.pollMs));
  }
}

// Clever Cloud requires an HTTP service on 8080; it exposes the last known state.
createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(status));
}).listen(config.port, '0.0.0.0');

log(`dispatcher started: group ${config.gitlab.group}, tags ${config.gitlab.runnerTags.join(',')}, runner apps "${config.appPrefix}*", ${JSON.stringify(config.settings)}, dryRun=${config.dryRun}`);
void pollForever();
