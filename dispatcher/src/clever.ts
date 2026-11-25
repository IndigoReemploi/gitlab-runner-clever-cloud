// Same calls as `clever restart` and `clever stop`, made with an API token
// (clever tokens create) against api-bridge.

import { parseRunningJobs } from './decide.ts';

export type CleverConfig = { apiUrl: string; token: string; orgId: string };

type App = { state: string; vhosts?: { fqdn: string }[] };

async function call(cfg: CleverConfig, method: string, appId: string, path: string): Promise<unknown> {
  const res = await fetch(`${cfg.apiUrl}/v2/organisations/${cfg.orgId}/applications/${appId}${path}`, {
    method,
    headers: { Authorization: `Bearer ${cfg.token}` },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Clever API ${method} ${appId}${path}: HTTP ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

export async function getApp(cfg: CleverConfig, appId: string): Promise<{ up: boolean; state: string; host: string | null }> {
  const app = (await call(cfg, 'GET', appId, '')) as App;
  // SHOULD_BE_DOWN is the only "stopped" state; any other (running, deploying)
  // counts as started, so the app is not restarted in a loop.
  const fqdn = app.vhosts?.[0]?.fqdn ?? null;
  return { up: app.state !== 'SHOULD_BE_DOWN', state: app.state, host: fqdn ? fqdn.replace(/\/+$/, '') : null };
}

export async function start(cfg: CleverConfig, appId: string): Promise<void> {
  await call(cfg, 'POST', appId, '/instances');
}

export async function stop(cfg: CleverConfig, appId: string): Promise<void> {
  await call(cfg, 'DELETE', appId, '/instances');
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
