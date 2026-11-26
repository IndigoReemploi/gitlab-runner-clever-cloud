// Counts the jobs of a GitLab group that wait for, or run on, the runner pool.

import { matchesRunner, type JobCounts } from './decide.ts';

export type GitlabConfig = { url: string; token: string; group: string; runnerTags: string[] };

// GitLab refuses `Project.jobs` for more than one project per query. Going
// through each project's running and pending pipelines, then their jobs, reads
// the whole group with one query per page of 100 projects.
//
// The page sizes cap what is counted: 10 pipelines per project and scope, 50
// active jobs per pipeline. Beyond that the count is low.
const ACTIVE_JOBS = 'jobs(statuses: [PENDING, RUNNING], first: 50) { nodes { status tags } }';
const QUERY = `
query ($group: ID!, $after: String) {
  group(fullPath: $group) {
    projects(includeSubgroups: true, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        running: pipelines(scope: RUNNING, first: 10) { nodes { ${ACTIVE_JOBS} } }
        pending: pipelines(scope: PENDING, first: 10) { nodes { ${ACTIVE_JOBS} } }
      }
    }
  }
}`;

type Job = { status: string; tags: string[] | null };
type Pipelines = { nodes: { jobs: { nodes: Job[] } }[] };
type ProjectsPage = {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: { running: Pipelines; pending: Pipelines }[];
};
type GraphqlResponse = { data?: { group: { projects: ProjectsPage } | null }; errors?: { message: string }[] };

/**
 * Counts the group's pending and running jobs that the pool's runners can
 * take. Throws unless GitLab gives a complete answer: the caller must not
 * decide on a partial count.
 */
export async function countActiveJobs(cfg: GitlabConfig): Promise<JobCounts> {
  const counts: JobCounts = { pending: 0, running: 0 };
  let cursor: string | null = null;

  do {
    const page = await fetchProjectsPage(cfg, cursor);
    for (const project of page.nodes) {
      for (const pipeline of [...project.running.nodes, ...project.pending.nodes]) {
        for (const job of pipeline.jobs.nodes) {
          if (!matchesRunner(job.tags ?? [], cfg.runnerTags)) continue;
          if (job.status === 'PENDING') counts.pending++;
          else counts.running++;
        }
      }
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);

  return counts;
}

async function fetchProjectsPage(cfg: GitlabConfig, after: string | null): Promise<ProjectsPage> {
  const res = await fetch(`${cfg.url}/api/graphql`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: QUERY, variables: { group: cfg.group, after } }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`GitLab GraphQL HTTP ${res.status}`);

  const body = (await res.json()) as GraphqlResponse;
  // GraphQL reports a failed query with HTTP 200 and an `errors` list.
  if (body.errors?.length) throw new Error(`GitLab GraphQL: ${body.errors[0].message}`);
  // A group the token cannot see comes back as null, without any error.
  const page = body.data?.group?.projects;
  if (!page) throw new Error(`GitLab group not found or not accessible: ${cfg.group}`);
  return page;
}
