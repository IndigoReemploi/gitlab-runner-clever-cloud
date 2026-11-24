import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, matchesRunner, wantedInstances, type Observation } from './decide.ts';

const s = { maxInstances: 4, jobsPerInstance: 2, idleStopMs: 300_000 };
const obs = (o: Partial<Observation>): Observation => ({
  activeJobs: 0,
  appUp: true,
  instances: 1,
  lastActiveAt: 0,
  now: 0,
  ...o,
});

test('dimensionnement : arrondi supérieur, plafonné', () => {
  assert.equal(wantedInstances(1, s), 1);
  assert.equal(wantedInstances(2, s), 1);
  assert.equal(wantedInstances(3, s), 2);
  assert.equal(wantedInstances(50, s), 4);
});

test('app arrêtée + jobs : démarre avec la bonne taille', () => {
  assert.deepEqual(decide(obs({ appUp: false, activeJobs: 5 }), s), { type: 'start', instances: 3 });
});

test('app en marche + plus de jobs que de places : ajoute des instances', () => {
  assert.deepEqual(decide(obs({ activeJobs: 5, instances: 1 }), s), { type: 'scale', instances: 3 });
});

test('ne retire jamais d instance tant qu il reste des jobs', () => {
  assert.equal(decide(obs({ activeJobs: 1, instances: 4 }), s).type, 'none');
});

test('inactive : attend le délai avant d arrêter', () => {
  assert.equal(decide(obs({ lastActiveAt: 0, now: 299_000 }), s).type, 'none');
  assert.deepEqual(decide(obs({ lastActiveAt: 0, now: 300_000 }), s), { type: 'stop' });
});

test('arrêtée et aucun job : ne fait rien', () => {
  assert.equal(decide(obs({ appUp: false, now: 999_999_999 }), s).type, 'none');
});

test('tags : tous les tags du job doivent être ceux du runner', () => {
  assert.equal(matchesRunner(['clever'], ['clever']), true);
  assert.equal(matchesRunner([], ['clever']), false);
  assert.equal(matchesRunner(['clever', 'gpu'], ['clever']), false);
  assert.equal(matchesRunner(['docker'], ['clever']), false);
});
