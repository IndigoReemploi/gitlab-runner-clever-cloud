// Reads the dispatcher's settings from the environment and checks them.
//
// A wrong value stops the dispatcher at startup instead of being replaced by a
// default: a typo must not silently turn a dry run into a real one, or an
// empty prefix into "every Docker app of the organisation is a runner".

import type { CleverConfig } from './clever.ts';
import type { Settings } from './decide.ts';
import type { GitlabConfig } from './gitlab.ts';

export type Config = {
  gitlab: GitlabConfig;
  clever: CleverConfig;
  /** The pool is every Docker app of the organisation whose name starts with this. */
  appPrefix: string;
  settings: Settings;
  pollMs: number;
  /** Observes and logs decisions without sending any order. */
  dryRun: boolean;
  /** Logs every poll instead of only the changes. */
  verbose: boolean;
  port: number;
};

export type Env = Record<string, string | undefined>;

const DAY_SECONDS = 86_400;

/** Throws an Error naming the variable when a setting is missing or invalid. */
export function loadConfig(env: Env): Config {
  const runnerTags = text(env, 'RUNNER_TAGS', 'clever')
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
  if (runnerTags.length === 0) throw new Error('RUNNER_TAGS holds no tag');

  return {
    gitlab: {
      url: baseUrl(env, 'GITLAB_URL', 'https://gitlab.com'),
      token: required(env, 'GITLAB_TOKEN'),
      group: required(env, 'GITLAB_GROUP'),
      runnerTags,
    },
    clever: {
      apiUrl: baseUrl(env, 'CLEVER_API_URL', 'https://api-bridge.clever-cloud.com'),
      token: required(env, 'CC_API_TOKEN', 'CLEVER_API_TOKEN'),
      orgId: required(env, 'RUNNER_ORG_ID'),
      networkGroupId: networkGroupId(env, 'RUNNER_NETWORK_GROUP_ID'),
    },
    appPrefix: text(env, 'RUNNER_APP_PREFIX', 'gitlab-runner-'),
    settings: {
      // Must stay equal to RUNNER_CONCURRENT of the runner apps.
      jobsPerRunner: wholeNumber(env, 'JOBS_PER_RUNNER', 2, 100),
      idleStopMs: wholeNumber(env, 'IDLE_STOP_SECONDS', 300, DAY_SECONDS) * 1000,
      unreachableMs: wholeNumber(env, 'UNREACHABLE_SECONDS', 180, DAY_SECONDS) * 1000,
    },
    pollMs: wholeNumber(env, 'POLL_SECONDS', 30, 3600) * 1000,
    dryRun: flag(env, 'DRY_RUN'),
    verbose: flag(env, 'VERBOSE'),
    // Clever Cloud expects the HTTP service on 8080.
    port: wholeNumber(env, 'PORT', 8080, 65_535),
  };
}

/** The variable's value, trimmed. A blank variable counts as unset. */
function read(env: Env, name: string): string | undefined {
  return env[name]?.trim() || undefined;
}

function text(env: Env, name: string, fallback: string): string {
  return read(env, name) ?? fallback;
}

/** The first of the given variables that is set. */
function required(env: Env, ...names: string[]): string {
  for (const name of names) {
    const value = read(env, name);
    if (value !== undefined) return value;
  }
  throw new Error(`missing environment variable: ${names.join(' or ')}`);
}

function wholeNumber(env: Env, name: string, fallback: number, max: number): number {
  const raw = read(env, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < 1 || value > max) {
    throw new Error(`${name}="${raw}" is not a whole number from 1 to ${max}`);
  }
  return value;
}

/** Only true and false are accepted: DRY_RUN=1 must not mean "act for real". */
function flag(env: Env, name: string): boolean {
  const raw = read(env, name)?.toLowerCase();
  if (raw === undefined || raw === 'false') return false;
  if (raw === 'true') return true;
  throw new Error(`${name}="${raw}" is neither true nor false`);
}

/**
 * The id is part of the host name the runners' metrics are read from: a label
 * or a mistyped id would leave every started runner unreadable, so never
 * stopped.
 */
function networkGroupId(env: Env, name: string): string {
  const raw = required(env, name);
  if (!/^ng_[0-9a-f-]+$/.test(raw)) throw new Error(`${name}="${raw}" is not a Network Group id (ng_...)`);
  return raw;
}

/** An http(s) URL without its trailing slash, ready to be followed by a path. */
function baseUrl(env: Env, name: string, fallback: string): string {
  const raw = text(env, name, fallback);
  if (!/^https?:\/\//.test(raw) || !URL.canParse(raw)) throw new Error(`${name}="${raw}" is not an http(s) URL`);
  return raw.replace(/\/+$/, '');
}
