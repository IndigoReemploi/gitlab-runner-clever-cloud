import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { countActiveJobs, type GitlabConfig } from './gitlab.ts';

const cfg: GitlabConfig = { url: 'https://gitlab.example', token: 'secret', group: 'my/group', runnerTags: ['clever'] };

type Job = { status: 'PENDING' | 'RUNNING'; tags: string[] | null };
type Request = { url: string; authorization: string | null; variables: { group: string; after: string | null } };

const pipeline = (...jobs: Job[]) => ({ jobs: { nodes: jobs } });
const project = (running: Job[][], pending: Job[][] = []) => ({
  running: { nodes: running.map((jobs) => pipeline(...jobs)) },
  pending: { nodes: pending.map((jobs) => pipeline(...jobs)) },
});
const page = (projects: object[], endCursor: string | null = null) =>
  Response.json({ data: { group: { projects: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes: projects } } } });

/** Replaces `fetch` for one test: records each GraphQL request and gives the answers in order. */
function stubGitlab(t: TestContext, ...answers: (() => Response)[]): Request[] {
  const requests: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      authorization: new Headers(init?.headers).get('authorization'),
      variables: JSON.parse(String(init?.body)).variables,
    });
    const answer = answers[requests.length - 1];
    assert.ok(answer, `unexpected request number ${requests.length}`);
    return answer();
  });
  return requests;
}

test('counts the pending and running jobs of every project and pipeline of the group', async (t) => {
  const requests = stubGitlab(t, () =>
    page([
      project(
        [[{ status: 'RUNNING', tags: ['clever'] }, { status: 'PENDING', tags: ['clever'] }], [{ status: 'RUNNING', tags: ['clever'] }]],
        [[{ status: 'PENDING', tags: ['clever'] }]],
      ),
      project([], [[{ status: 'PENDING', tags: ['clever'] }]]),
      project([]),
    ]),
  );

  assert.deepEqual(await countActiveJobs(cfg), { pending: 3, running: 2 });
  assert.deepEqual(requests, [
    { url: 'https://gitlab.example/api/graphql', authorization: 'Bearer secret', variables: { group: 'my/group', after: null } },
  ]);
});

test('leaves out the jobs the pool cannot take: untagged, or with a tag the runner does not have', async (t) => {
  stubGitlab(t, () =>
    page([
      project([
        [
          { status: 'RUNNING', tags: ['clever'] },
          { status: 'RUNNING', tags: [] },
          { status: 'RUNNING', tags: null },
          { status: 'PENDING', tags: ['clever', 'gpu'] },
          { status: 'PENDING', tags: ['shared'] },
        ],
      ]),
    ]),
  );

  assert.deepEqual(await countActiveJobs(cfg), { pending: 0, running: 1 });
});

test('reads every page of projects, each from the cursor of the previous one', async (t) => {
  const requests = stubGitlab(
    t,
    () => page([project([[{ status: 'RUNNING', tags: ['clever'] }]])], 'cursor-1'),
    () => page([project([], [[{ status: 'PENDING', tags: ['clever'] }]])], 'cursor-2'),
    () => page([project([[{ status: 'RUNNING', tags: ['clever'] }]])]),
  );

  assert.deepEqual(await countActiveJobs(cfg), { pending: 1, running: 2 });
  assert.deepEqual(
    requests.map((request) => request.variables.after),
    [null, 'cursor-1', 'cursor-2'],
  );
});

test('throws instead of returning a partial count when a page fails', async (t) => {
  stubGitlab(
    t,
    () => page([project([[{ status: 'RUNNING', tags: ['clever'] }]])], 'cursor-1'),
    () => new Response('bad gateway', { status: 502 }),
  );

  await assert.rejects(countActiveJobs(cfg), /GitLab GraphQL HTTP 502/);
});

test('a failed query, answered with HTTP 200 and an error list, throws with its first message', async (t) => {
  stubGitlab(t, () => Response.json({ errors: [{ message: 'Query has complexity of 300' }, { message: 'second' }] }));

  await assert.rejects(countActiveJobs(cfg), /^Error: GitLab GraphQL: Query has complexity of 300$/);
});

test('a group the token cannot see, answered as null without any error, throws', async (t) => {
  stubGitlab(t, () => Response.json({ data: { group: null } }));

  await assert.rejects(countActiveJobs(cfg), /GitLab group not found or not accessible: my\/group/);
});
