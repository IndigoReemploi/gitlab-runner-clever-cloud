import { matchesRunner } from './decide.ts';

// Le champ `jobs` d'un projet ne peut pas être demandé pour plusieurs projets à
// la fois ; en passant par les pipelines actifs, une seule requête suffit.
const JOBS = 'jobs(statuses: [PENDING, RUNNING], first: 50) { nodes { status tags } }';
const QUERY = `
query ($group: ID!, $after: String) {
  group(fullPath: $group) {
    projects(includeSubgroups: true, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        running: pipelines(scope: RUNNING, first: 10) { nodes { ${JOBS} } }
        pending: pipelines(scope: PENDING, first: 10) { nodes { ${JOBS} } }
      }
    }
  }
}`;

type Job = { status: string; tags: string[] | null };
type Pipelines = { nodes: { jobs: { nodes: Job[] } }[] };
type Page = {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: { running: Pipelines; pending: Pipelines }[];
};

export type GitlabConfig = { url: string; token: string; group: string; runnerTags: string[] };

/** Compte les jobs en attente ou en cours du groupe destinés à la flotte. */
export async function countActiveJobs(cfg: GitlabConfig): Promise<{ pending: number; running: number }> {
  let pending = 0;
  let running = 0;
  let after: string | null = null;

  do {
    const res = await fetch(`${cfg.url}/api/graphql`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: QUERY, variables: { group: cfg.group, after } }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`GitLab GraphQL HTTP ${res.status}`);
    const body = (await res.json()) as { data?: { group: { projects: Page } | null }; errors?: { message: string }[] };
    if (body.errors?.length) throw new Error(`GitLab GraphQL : ${body.errors[0].message}`);
    const page = body.data?.group?.projects;
    if (!page) throw new Error(`groupe GitLab introuvable ou inaccessible : ${cfg.group}`);

    for (const project of page.nodes) {
      for (const pipeline of [...project.running.nodes, ...project.pending.nodes]) {
        for (const job of pipeline.jobs.nodes) {
          if (!matchesRunner(job.tags ?? [], cfg.runnerTags)) continue;
          if (job.status === 'PENDING') pending++;
          else running++;
        }
      }
    }
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);

  return { pending, running };
}
