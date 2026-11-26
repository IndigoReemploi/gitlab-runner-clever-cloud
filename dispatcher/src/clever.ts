// Clever Cloud side of the dispatcher: lists the runner apps, starts and stops
// them, and reads a runner's job count from its metrics endpoint.
//
// The API calls are the ones `clever restart` and `clever stop` make, sent to
// api-bridge with an API token (`clever tokens create`).

import { parseRunningJobs } from './decide.ts';

export type CleverConfig = { apiUrl: string; token: string; orgId: string };

export type RunnerAppInfo = {
  id: string;
  name: string;
  up: boolean;
  state: string;
  /** Public host name of the app, where the runner serves its metrics. */
  host: string | null;
};

type ApiApp = { id: string; name: string; state: string; instance?: { type?: string }; vhosts?: { fqdn: string }[] };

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
    .map((app) => {
      const fqdn = app.vhosts?.[0]?.fqdn ?? null;
      return {
        id: app.id,
        name: app.name,
        // Any state but the stopped one (running, deploying) counts as
        // started, so that an app being deployed is not started again.
        up: app.state !== STOPPED_STATE,
        state: app.state,
        host: fqdn ? fqdn.replace(/\/+$/, '') : null,
      };
    });
}

export async function start(cfg: CleverConfig, appId: string): Promise<void> {
  await call(cfg, 'POST', `/${appId}/instances`);
}

export async function stop(cfg: CleverConfig, appId: string): Promise<void> {
  await call(cfg, 'DELETE', `/${appId}/instances`);
}

/**
 * Jobs currently running on a runner app, read from its metrics endpoint.
 * Returns null when the runner cannot be reached: the caller treats that as
 * "busy", never as "idle".
 */
export async function runningJobs(host: string | null): Promise<number | null> {
  if (!host) return null;
  try {
    const res = await fetch(`https://${host}/metrics`, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return null;
    return parseRunningJobs(await res.text());
  } catch {
    return null;
  }
}
