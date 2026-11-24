import { createServer } from 'node:http';
import { decide, type Settings } from './decide.ts';
import { countActiveJobs, type GitlabConfig } from './gitlab.ts';
import * as clever from './clever.ts';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`variable d'environnement manquante : ${name}`);
  return value;
}
const int = (name: string, fallback: number) => Number.parseInt(process.env[name] ?? '', 10) || fallback;

const gitlab: GitlabConfig = {
  url: process.env.GITLAB_URL ?? 'https://gitlab.com',
  token: required('GITLAB_TOKEN'),
  group: required('GITLAB_GROUP'),
  runnerTags: (process.env.RUNNER_TAGS ?? 'clever').split(',').map((t) => t.trim()).filter(Boolean),
};
const cleverCfg: clever.CleverConfig = {
  apiUrl: process.env.CLEVER_API_URL ?? 'https://api-bridge.clever-cloud.com',
  token: process.env.CC_API_TOKEN ?? required('CLEVER_API_TOKEN'),
  orgId: required('RUNNER_ORG_ID'),
  appId: required('RUNNER_APP_ID'),
};
const settings: Settings = {
  maxInstances: int('MAX_INSTANCES', 4),
  // Doit rester égal au RUNNER_CONCURRENT de l'app gitlab-runner.
  jobsPerInstance: int('JOBS_PER_INSTANCE', 2),
  idleStopMs: int('IDLE_STOP_SECONDS', 300) * 1000,
};
const pollMs = int('POLL_SECONDS', 30) * 1000;
// DRY_RUN=true : observe et journalise les décisions sans toucher à l'app.
const dryRun = process.env.DRY_RUN === 'true';

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

let lastActiveAt = Date.now();
let status: Record<string, unknown> = { state: 'démarrage' };

async function tick(): Promise<void> {
  // Si GitLab ou Clever Cloud ne répond pas, on ne décide rien : surtout pas
  // d'arrêt sur une information manquante.
  const jobs = await countActiveJobs(gitlab);
  const app = await clever.getApp(cleverCfg);
  const activeJobs = jobs.pending + jobs.running;
  const now = Date.now();
  if (activeJobs > 0) lastActiveAt = now;

  const action = decide({ activeJobs, appUp: app.up, instances: app.instances, lastActiveAt, now }, settings);
  status = { at: new Date(now).toISOString(), jobs, app, action, dryRun };

  if (action.type === 'none') return;
  log(`${dryRun ? '[dry-run] ' : ''}${JSON.stringify(action)} (jobs ${JSON.stringify(jobs)}, app ${app.state} x${app.instances})`);
  if (dryRun) return;

  if (action.type === 'start') {
    await clever.setInstances(cleverCfg, action.instances);
    await clever.start(cleverCfg);
  } else if (action.type === 'scale') {
    await clever.setInstances(cleverCfg, action.instances);
  } else {
    await clever.stop(cleverCfg);
  }
}

async function loop(): Promise<void> {
  for (;;) {
    try {
      await tick();
    } catch (err) {
      status = { ...status, error: String(err), errorAt: new Date().toISOString() };
      log(`erreur : ${err}`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

// Clever Cloud exige un service HTTP sur 8080 ; il expose le dernier état connu.
createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(status));
}).listen(Number(process.env.PORT ?? 8080), '0.0.0.0');

log(`dispatcher démarré : groupe ${gitlab.group}, tags ${gitlab.runnerTags.join(',')}, ${JSON.stringify(settings)}, dryRun=${dryRun}`);
void loop();
