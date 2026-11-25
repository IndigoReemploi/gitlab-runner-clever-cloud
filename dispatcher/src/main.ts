import { createServer } from 'node:http';
import { decide, type RunnerApp, type Settings } from './decide.ts';
import { countActiveJobs, type GitlabConfig } from './gitlab.ts';
import * as clever from './clever.ts';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing environment variable: ${name}`);
  return value;
}
const int = (name: string, fallback: number) => Number.parseInt(process.env[name] ?? '', 10) || fallback;
const list = (value: string) => value.split(',').map((v) => v.trim()).filter(Boolean);

const gitlab: GitlabConfig = {
  url: process.env.GITLAB_URL ?? 'https://gitlab.com',
  token: required('GITLAB_TOKEN'),
  group: required('GITLAB_GROUP'),
  runnerTags: list(process.env.RUNNER_TAGS ?? 'clever'),
};
const cleverCfg: clever.CleverConfig = {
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
// DRY_RUN=true: observes and logs decisions without touching the apps.
const dryRun = process.env.DRY_RUN === 'true';
const verbose = process.env.VERBOSE === 'true';

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

const idleSince = new Map<string, number>();
let lastSeen = '';
let status: Record<string, unknown> = { state: 'starting' };

type ObservedRunner = RunnerApp & { name: string; state: string };

async function observe(app: clever.RunnerAppInfo, now: number): Promise<ObservedRunner> {
  const runningJobs = app.up ? await clever.runningJobs(app.host) : null;
  if (app.up && runningJobs === 0) {
    if (!idleSince.has(app.id)) idleSince.set(app.id, now);
  } else {
    idleSince.delete(app.id);
  }
  return { id: app.id, name: app.name, up: app.up, state: app.state, runningJobs, idleSince: idleSince.get(app.id) ?? null };
}

async function tick(): Promise<void> {
  // If GitLab or Clever Cloud does not answer, decide nothing: above all, no
  // stop on missing information.
  const jobs = await countActiveJobs(gitlab);
  const now = Date.now();
  const discovered = await clever.listRunnerApps(cleverCfg, appPrefix);
  const apps = await Promise.all(discovered.map((app) => observe(app, now)));
  for (const id of idleSince.keys()) if (!apps.some((a) => a.id === id)) idleSince.delete(id);
  const nameOf = (appId: string) => apps.find((a) => a.id === appId)?.name ?? appId;
  const actions = decide(jobs.pending + jobs.running, apps, now, settings);
  status = { at: new Date(now).toISOString(), jobs, runners: apps, actions, dryRun };

  // One line whenever what we observe changes, so quiet periods stay quiet.
  // VERBOSE=true logs every poll.
  const up = apps.filter((a) => a.up);
  const busy = up.filter((a) => a.runningJobs !== 0).length;
  const seen = `jobs pending=${jobs.pending} running=${jobs.running}, runners up=${up.length}/${apps.length} busy=${busy}`;
  if (verbose || seen !== lastSeen) log(seen);
  lastSeen = seen;

  for (const action of actions) {
    log(`${dryRun ? '[dry-run] ' : ''}${action.type} ${nameOf(action.appId)}`);
    if (dryRun) continue;
    if (action.type === 'start') await clever.start(cleverCfg, action.appId);
    else {
      await clever.stop(cleverCfg, action.appId);
      idleSince.delete(action.appId);
    }
  }
}

async function loop(): Promise<void> {
  for (;;) {
    try {
      await tick();
    } catch (err) {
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

log(`dispatcher started: group ${gitlab.group}, tags ${gitlab.runnerTags.join(',')}, runner apps "${appPrefix}*", ${JSON.stringify(settings)}, dryRun=${dryRun}`);
void loop();
