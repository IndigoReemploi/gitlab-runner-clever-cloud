// Clever Cloud side of the dispatcher: lists the runner apps, starts and stops
// them, and reads a runner's job count from its metrics endpoint.
//
// The API calls are the ones `clever restart` and `clever stop` make, sent to
// api-bridge with an API token (`clever tokens create`).
//
// The metrics are read through a Network Group, the private network Clever
// Cloud sets up between the apps linked to it. The runner apps have no public
// domain: GitLab Runner serves, on the same port as its metrics, the URL of
// every running job and Go profiling, and has no setting to turn them off.

import { parseRunningJobs } from './decide.ts';

export type CleverConfig = {
  apiUrl: string;
  token: string;
  orgId: string;
  /** Network Group (`ng_...`) the dispatcher and every runner app are linked to. */
  networkGroupId: string;
};

export type RunnerAppInfo = {
  id: string;
  name: string;
  up: boolean;
  state: string;
};

type ApiApp = { id: string; name: string; state: string; instance?: { type?: string } };
type ApiDeployment = { date: number; state: string; action: string };

// The port Clever Cloud maps to the runner's container, the only one that can
// be reached through the Network Group when the Docker socket is mounted.
const RUNNER_PORT = 8080;

const STOPPED_STATE = 'SHOULD_BE_DOWN';

async function call(cfg: CleverConfig, method: string, path: string): Promise<unknown> {
  const res = await fetch(`${cfg.apiUrl}/v2/organisations/${cfg.orgId}/applications${path}`, {
    method,
    headers: { Authorization: `Bearer ${cfg.token}` },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Clever API ${method} applications${path}: HTTP ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

/**
 * Lists the pool: every Docker app of the organisation whose name starts with
 * the prefix. Adding or deleting such an app changes the pool at the next
 * poll, with no dispatcher change. Only Docker apps count, so that a
 * dispatcher sharing the prefix (it is a Node app) never manages itself.
 * Sorted by name, numbers compared as numbers, so runners start in order.
 */
export async function listRunnerApps(cfg: CleverConfig, namePrefix: string): Promise<RunnerAppInfo[]> {
  const apps = (await call(cfg, 'GET', '')) as ApiApp[];
  return apps
    .filter((app) => app.name.startsWith(namePrefix) && app.instance?.type === 'docker')
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
    .map((app) => ({
      id: app.id,
      name: app.name,
      // Any state but the stopped one (running, deploying) counts as
      // started, so that an app being deployed is not started again.
      up: app.state !== STOPPED_STATE,
      state: app.state,
    }));
}

export async function start(cfg: CleverConfig, appId: string): Promise<void> {
  await call(cfg, 'POST', `/${appId}/instances`);
}

export async function stop(cfg: CleverConfig, appId: string): Promise<void> {
  await call(cfg, 'DELETE', `/${appId}/instances`);
}

/**
 * Date (ms since epoch) of the app's last deployment when that deployment
 * failed and left the app without an instance; null otherwise.
 *
 * After such a failure Clever Cloud keeps reporting the app as started and
 * does not deploy it again: without this check it would look like a runner
 * that is starting, then like one that does not answer.
 *
 * The instances are read too because a failed deployment does not prove that
 * nothing runs: an instance of an earlier deployment may still be there, with
 * jobs, and a new start order would replace it.
 */
export async function failedDeploymentDate(cfg: CleverConfig, appId: string): Promise<number | null> {
  const [last] = (await call(cfg, 'GET', `/${appId}/deployments?limit=1`)) as ApiDeployment[];
  if (last?.state !== 'FAIL' || last.action !== 'DEPLOY') return null;
  const instances = (await call(cfg, 'GET', `/${appId}/instances`)) as unknown[];
  return instances.length === 0 ? last.date : null;
}

/**
 * Address of a runner app's metrics inside the Network Group. The name only
 * resolves from an instance linked to the group, and only while the runner app
 * has a running instance.
 *
 * Clever Cloud's ids hold an underscore, which a host name does not allow and
 * some HTTP clients refuse; the same name written with hyphens resolves too.
 */
export function metricsUrl(appId: string, networkGroupId: string): string {
  const host = `${appId}.m.${networkGroupId}.cc-ng.cloud`.replaceAll('_', '-');
  // Plain HTTP: the Network Group encrypts the traffic between its members.
  return `http://${host}:${RUNNER_PORT}/metrics`;
}

/**
 * Jobs currently running on a runner app, read from its metrics endpoint.
 * Returns null when the runner cannot be reached (starting, overloaded, not
 * linked to the Network Group): the caller treats that as "busy", never as
 * "idle".
 */
export async function runningJobs(cfg: CleverConfig, appId: string): Promise<number | null> {
  try {
    const res = await fetch(metricsUrl(appId, cfg.networkGroupId), { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return null;
    return parseRunningJobs(await res.text());
  } catch {
    return null;
  }
}
