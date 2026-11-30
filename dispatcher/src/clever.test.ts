import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { listRunnerApps, metricsUrl, runningJobs, start, stop, type CleverConfig } from './clever.ts';

const cfg: CleverConfig = { apiUrl: 'https://api.example', token: 'secret', orgId: 'orga_x', networkGroupId: 'ng_5e6f7a8b-1111' };

type Call = { url: string; method: string; authorization: string | null };

/** Replaces `fetch` for one test: records each call and answers with `respond`. */
function stubFetch(t: TestContext, respond: (call: Call) => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      authorization: new Headers(init?.headers).get('authorization'),
    };
    calls.push(call);
    return respond(call);
  });
  return calls;
}

const apiApp = (name: string, state: string, type = 'docker') => ({ id: `app_${name}`, name, state, instance: { type } });

test('metrics address: the member name of the app in the Network Group, underscores written as hyphens', () => {
  assert.equal(
    metricsUrl('app_1a2b3c4d-0000', 'ng_5e6f7a8b-1111'),
    'http://app-1a2b3c4d-0000.m.ng-5e6f7a8b-1111.cc-ng.cloud:8080/metrics',
  );
});

test('pool: the Docker apps whose name starts with the prefix, numbers sorted as numbers', async (t) => {
  const calls = stubFetch(t, () =>
    Response.json([
      apiApp('gitlab-runner-10', 'SHOULD_BE_DOWN'),
      apiApp('gitlab-runner-2', 'SHOULD_BE_UP'),
      apiApp('gitlab-runner-1', 'SHOULD_BE_DOWN'),
      apiApp('gitlab-runner-dispatcher', 'SHOULD_BE_UP', 'node'),
      apiApp('other-app', 'SHOULD_BE_UP'),
    ]),
  );

  const pool = await listRunnerApps(cfg, 'gitlab-runner-');

  assert.deepEqual(
    pool.map((app) => app.name),
    ['gitlab-runner-1', 'gitlab-runner-2', 'gitlab-runner-10'],
  );
  assert.deepEqual(calls, [{ url: 'https://api.example/v2/organisations/orga_x/applications', method: 'GET', authorization: 'Bearer secret' }]);
});

test('pool: only the stopped state counts as stopped, so an app being deployed is not started again', async (t) => {
  stubFetch(t, () =>
    Response.json([
      apiApp('gitlab-runner-1', 'SHOULD_BE_DOWN'),
      apiApp('gitlab-runner-2', 'SHOULD_BE_UP'),
      apiApp('gitlab-runner-3', 'WANTS_TO_BE_UP'),
    ]),
  );

  const pool = await listRunnerApps(cfg, 'gitlab-runner-');

  assert.deepEqual(
    pool.map((app) => [app.id, app.up, app.state]),
    [
      ['app_gitlab-runner-1', false, 'SHOULD_BE_DOWN'],
      ['app_gitlab-runner-2', true, 'SHOULD_BE_UP'],
      ['app_gitlab-runner-3', true, 'WANTS_TO_BE_UP'],
    ],
  );
});

test('start and stop: the calls `clever restart` and `clever stop` make, on the instances of the app', async (t) => {
  // Clever Cloud answers these orders with an empty body.
  const calls = stubFetch(t, () => new Response(null, { status: 204 }));

  await start(cfg, 'app_a');
  await stop(cfg, 'app_a');

  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.url}`),
    [
      'POST https://api.example/v2/organisations/orga_x/applications/app_a/instances',
      'DELETE https://api.example/v2/organisations/orga_x/applications/app_a/instances',
    ],
  );
});

test('a refused order throws with the status and the start of the answer', async (t) => {
  stubFetch(t, () => new Response(`Your CPU quota has been hit ${'x'.repeat(500)}`, { status: 402 }));

  await assert.rejects(start(cfg, 'app_a'), (err: Error) => {
    assert.match(err.message, /^Clever API POST applications\/app_a\/instances: HTTP 402 Your CPU quota has been hit x+$/);
    // The answer is cut: the message ends up in the public status.
    assert.ok(err.message.length < 300);
    return true;
  });
});

test('job count: read from the metrics of the app, through the Network Group', async (t) => {
  const calls = stubFetch(t, () => new Response('gitlab_runner_jobs{state="running"} 2\ngitlab_runner_jobs{state="idle"} 0\n'));

  assert.equal(await runningJobs(cfg, 'app_1a2b3c4d-0000'), 2);
  assert.equal(calls[0].url, 'http://app-1a2b3c4d-0000.m.ng-5e6f7a8b-1111.cc-ng.cloud:8080/metrics');
});

test('job count: unknown, never zero, when the runner cannot be read', async (t) => {
  // Even with a readable gauge in its body, an error answer is not a count.
  let respond: () => Response = () => new Response('gitlab_runner_jobs{state="idle"} 0\n', { status: 503 });
  stubFetch(t, () => respond());
  assert.equal(await runningJobs(cfg, 'app_a'), null, 'error status');

  respond = () => {
    throw new TypeError('fetch failed');
  };
  assert.equal(await runningJobs(cfg, 'app_a'), null, 'no answer');

  respond = () => new Response('go_goroutines 12\n');
  assert.equal(await runningJobs(cfg, 'app_a'), null, 'no job gauge');
});
