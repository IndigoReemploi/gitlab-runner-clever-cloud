// Mêmes appels que `clever restart`, `clever stop` et `clever scale --instances`,
// faits avec un jeton d'API (clever tokens create) sur api-bridge.

export type CleverConfig = { apiUrl: string; token: string; orgId: string; appId: string };

type InstanceConfig = {
  minInstances: number;
  maxInstances: number;
  minFlavor: { name: string } | string;
  maxFlavor: { name: string } | string;
  [key: string]: unknown;
};
type App = { state: string; instance: InstanceConfig };

async function call(cfg: CleverConfig, method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${cfg.apiUrl}/v2/organisations/${cfg.orgId}/applications/${cfg.appId}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Clever API ${method} ${path || '/'} : HTTP ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

export async function getApp(cfg: CleverConfig): Promise<{ up: boolean; state: string; instances: number }> {
  const app = (await call(cfg, 'GET', '')) as App;
  // SHOULD_BE_DOWN est le seul état « arrêtée » ; tout autre état (en marche,
  // en cours de déploiement) compte comme démarrée pour ne pas relancer en boucle.
  return { up: app.state !== 'SHOULD_BE_DOWN', state: app.state, instances: app.instance.minInstances };
}

export async function setInstances(cfg: CleverConfig, count: number): Promise<void> {
  const app = (await call(cfg, 'GET', '')) as App;
  const flavor = (f: InstanceConfig['minFlavor']) => (typeof f === 'string' ? f : f.name);
  await call(cfg, 'PUT', '', {
    ...app.instance,
    minFlavor: flavor(app.instance.minFlavor),
    maxFlavor: flavor(app.instance.maxFlavor),
    minInstances: count,
    maxInstances: count,
  });
}

export async function start(cfg: CleverConfig): Promise<void> {
  await call(cfg, 'POST', '/instances');
}

export async function stop(cfg: CleverConfig): Promise<void> {
  await call(cfg, 'DELETE', '/instances');
}
