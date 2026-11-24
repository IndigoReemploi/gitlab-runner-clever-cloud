// Logique de décision, pure : aucun appel réseau ici.

export type Settings = {
  maxInstances: number;
  jobsPerInstance: number;
  idleStopMs: number;
};

export type Observation = {
  /** Jobs en attente ou en cours que la flotte doit traiter. */
  activeJobs: number;
  /** false uniquement si l'app est arrêtée. */
  appUp: boolean;
  /** Nombre d'instances configuré sur l'app. */
  instances: number;
  /** Dernier instant où un job actif a été vu (ou démarrage du dispatcher). */
  lastActiveAt: number;
  now: number;
};

export type Action =
  | { type: 'none'; reason: string }
  | { type: 'start'; instances: number }
  | { type: 'scale'; instances: number }
  | { type: 'stop' };

export function wantedInstances(activeJobs: number, s: Settings): number {
  return Math.min(s.maxInstances, Math.ceil(activeJobs / s.jobsPerInstance));
}

export function decide(o: Observation, s: Settings): Action {
  if (o.activeJobs > 0) {
    const wanted = wantedInstances(o.activeJobs, s);
    if (!o.appUp) return { type: 'start', instances: wanted };
    // On ne retire jamais d'instance tant qu'il reste des jobs : Clever Cloud
    // choisit laquelle arrêter, et ce pourrait être une instance occupée.
    if (wanted > o.instances) return { type: 'scale', instances: wanted };
    return { type: 'none', reason: 'capacité suffisante' };
  }

  if (!o.appUp) return { type: 'none', reason: 'arrêtée, aucun job' };
  const idleMs = o.now - o.lastActiveAt;
  if (idleMs >= s.idleStopMs) return { type: 'stop' };
  return { type: 'none', reason: `inactive depuis ${Math.round(idleMs / 1000)} s` };
}

/**
 * Un job est pour la flotte s'il porte au moins un tag et que le runner les
 * possède tous (règle d'attribution de GitLab pour un runner qui ne prend pas
 * les jobs sans tag).
 */
export function matchesRunner(jobTags: string[], runnerTags: string[]): boolean {
  return jobTags.length > 0 && jobTags.every((t) => runnerTags.includes(t));
}
