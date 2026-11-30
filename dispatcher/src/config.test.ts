import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, type Env } from './config.ts';

const minimal: Env = {
  GITLAB_TOKEN: 'gitlab',
  GITLAB_GROUP: 'my/group',
  CC_API_TOKEN: 'clever',
  RUNNER_ORG_ID: 'orga_x',
  RUNNER_NETWORK_GROUP_ID: 'ng_0a1b-2c3d',
};
const load = (extra: Env = {}) => loadConfig({ ...minimal, ...extra });

test('only the five required variables: every other setting has a default', () => {
  assert.deepEqual(load(), {
    gitlab: { url: 'https://gitlab.com', token: 'gitlab', group: 'my/group', runnerTags: ['clever'] },
    clever: { apiUrl: 'https://api-bridge.clever-cloud.com', token: 'clever', orgId: 'orga_x', networkGroupId: 'ng_0a1b-2c3d' },
    appPrefix: 'gitlab-runner-',
    settings: { jobsPerRunner: 2, idleStopMs: 300_000, unreachableMs: 180_000 },
    pollMs: 30_000,
    dryRun: false,
    verbose: false,
    port: 8080,
  });
});

test('a missing required variable is named in the error', () => {
  for (const name of ['GITLAB_TOKEN', 'GITLAB_GROUP', 'RUNNER_ORG_ID', 'RUNNER_NETWORK_GROUP_ID']) {
    assert.throws(() => load({ [name]: undefined }), new RegExp(`missing environment variable: ${name}`));
  }
  assert.throws(() => load({ CC_API_TOKEN: undefined }), /missing environment variable: CC_API_TOKEN or CLEVER_API_TOKEN/);
});

test('the Clever Cloud token is read from either name, CC_API_TOKEN first', () => {
  assert.equal(load({ CC_API_TOKEN: undefined, CLEVER_API_TOKEN: 'other' }).clever.token, 'other');
  assert.equal(load({ CLEVER_API_TOKEN: 'other' }).clever.token, 'clever');
});

test('a blank variable counts as unset', () => {
  // An empty prefix would otherwise put every Docker app of the organisation in the pool.
  assert.equal(load({ RUNNER_APP_PREFIX: '' }).appPrefix, 'gitlab-runner-');
  assert.equal(load({ CC_API_TOKEN: ' ', CLEVER_API_TOKEN: 'other' }).clever.token, 'other');
  assert.equal(load({ POLL_SECONDS: '' }).pollMs, 30_000);
  assert.equal(load({ PORT: '' }).port, 8080);
  assert.throws(() => load({ GITLAB_TOKEN: '  ' }), /missing environment variable: GITLAB_TOKEN/);
});

test('values are trimmed', () => {
  assert.equal(load({ GITLAB_TOKEN: ' gitlab\n' }).gitlab.token, 'gitlab');
  assert.equal(load({ POLL_SECONDS: ' 15 ' }).pollMs, 15_000);
});

test('durations are given in seconds and stored in milliseconds', () => {
  const config = load({ POLL_SECONDS: '15', IDLE_STOP_SECONDS: '120', UNREACHABLE_SECONDS: '60', JOBS_PER_RUNNER: '3' });
  assert.equal(config.pollMs, 15_000);
  assert.deepEqual(config.settings, { jobsPerRunner: 3, idleStopMs: 120_000, unreachableMs: 60_000 });
});

test('a number that is not a whole number in range is refused, not replaced by the default', () => {
  for (const value of ['0', '-1', '1.9', '10s', 'abc', '99999999']) {
    assert.throws(() => load({ POLL_SECONDS: value }), /POLL_SECONDS=".*" is not a whole number from 1 to 3600/, value);
  }
  assert.throws(() => load({ JOBS_PER_RUNNER: '0' }), /JOBS_PER_RUNNER/);
  assert.throws(() => load({ IDLE_STOP_SECONDS: '-5' }), /IDLE_STOP_SECONDS/);
  assert.throws(() => load({ UNREACHABLE_SECONDS: '2m' }), /UNREACHABLE_SECONDS/);
  assert.throws(() => load({ PORT: '70000' }), /PORT/);
});

test('flags accept true and false only', () => {
  assert.equal(load({ DRY_RUN: 'true' }).dryRun, true);
  assert.equal(load({ DRY_RUN: 'TRUE' }).dryRun, true);
  assert.equal(load({ DRY_RUN: 'false' }).dryRun, false);
  assert.equal(load({ VERBOSE: 'true' }).verbose, true);
  // DRY_RUN=1 read as "false" would act for real against the operator's intent.
  assert.throws(() => load({ DRY_RUN: '1' }), /DRY_RUN="1" is neither true nor false/);
  assert.throws(() => load({ VERBOSE: 'yes' }), /VERBOSE/);
});

test('the Network Group is given by its id, not by its label', () => {
  assert.equal(load({ RUNNER_NETWORK_GROUP_ID: ' ng_5e6f7a8b-1111 ' }).clever.networkGroupId, 'ng_5e6f7a8b-1111');
  for (const value of ['gitlab-runners', 'ng-5e6f7a8b', 'app_5e6f7a8b']) {
    assert.throws(() => load({ RUNNER_NETWORK_GROUP_ID: value }), /RUNNER_NETWORK_GROUP_ID=".*" is not a Network Group id/, value);
  }
});

test('runner tags: comma-separated, trimmed, at least one', () => {
  assert.deepEqual(load({ RUNNER_TAGS: ' clever , docker,' }).gitlab.runnerTags, ['clever', 'docker']);
  assert.deepEqual(load({ RUNNER_TAGS: '' }).gitlab.runnerTags, ['clever']);
  assert.throws(() => load({ RUNNER_TAGS: ' , ' }), /RUNNER_TAGS holds no tag/);
});

test('URLs: http(s) only, trailing slash removed', () => {
  assert.equal(load({ GITLAB_URL: 'https://gitlab.example.com/' }).gitlab.url, 'https://gitlab.example.com');
  assert.equal(load({ CLEVER_API_URL: 'http://127.0.0.1:9' }).clever.apiUrl, 'http://127.0.0.1:9');
  assert.throws(() => load({ GITLAB_URL: 'gitlab.com' }), /GITLAB_URL="gitlab.com" is not an http\(s\) URL/);
  assert.throws(() => load({ CLEVER_API_URL: 'ftp://example.com' }), /CLEVER_API_URL/);
});
