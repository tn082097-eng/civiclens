// SYNTHETIC fetchers only: fetchPolitician's independent sources run side by
// side, and the artifact (fields and warning order) is the same as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchPolitician, type PoliticianFetchDeps } from './fetch.js';

const wait = <T>(ms: number, value: T) => new Promise<T>(r => setTimeout(() => r(value), ms));
const STEP = 120;

function fakes(over: Partial<PoliticianFetchDeps> = {}, log: string[] = []): PoliticianFetchDeps {
  const timed = <T>(label: string, value: T) => async () => { log.push(`start ${label}`); const v = await wait(STEP, value); log.push(`end ${label}`); return v; };
  const base = {
    resolveMember: async () => ({ ok: true, bioguide: 'X000001', slug: 'jane-doe' }),
    fetchCongressMember: async () => ({ role: 'Representative', party: 'Independent', state: 'TX', chamber: 'house', inOffice: true }),
    fetchLegislatorsIndex: timed('legislators', new Map([['X000001', { officialFull: 'Jane Q. Doe', govtrack: 400001, fec: ['H0TX00001'] }]])),
    fetchCongressSponsored: timed('bills', [{ title: 'A bill' }]),
    fetchMemberCommittees: timed('committees', [{ code: 'HSAG', name: 'Agriculture' }]),
    fetchUpcomingMeetings: timed('meetings', [{ title: 'Hearing' }]),
    collectOfficialVotes: timed('votes', { votes: [{ rollKey: '119-2025/h6' }], coverage: { outcome: 'ok' } }),
    collectFecDonors: async (leg: any, canonicalName: string) => { log.push(`start donors ${canonicalName}`); return wait(STEP * 2, { donors: [{ name: 'Donor' }], error: null }); },
  };
  return { ...base, ...over } as unknown as PoliticianFetchDeps;
}

test('independent sources start together, so a member takes about as long as the slowest', async () => {
  const log: string[] = [];
  const t0 = performance.now();
  const r = await fetchPolitician('Jane Doe', fakes({}, log));
  const ms = performance.now() - t0;
  // Sequential would be legislators+bills+committees+meetings+votes+donors = 7 steps.
  assert.ok(ms < STEP * 5, `took ${Math.round(ms)}ms`);
  const firstEnd = log.findIndex(l => l.startsWith('end'));
  for (const src of ['legislators', 'bills', 'committees', 'votes'])
    assert.ok(log.indexOf(`start ${src}`) < firstEnd, `${src} waited for another source`);
  assert.ok(log.includes('start donors Jane Q. Doe'), 'donors use the canonical name');
  assert.ok(r);
  assert.equal(r.govtrackId, 400001);
  assert.deepEqual(r.bills, [{ title: 'A bill' }]);
  assert.deepEqual(r.upcomingMeetings, [{ title: 'Hearing' }]);
  assert.deepEqual(r.votes, [{ rollKey: '119-2025/h6' }]);
  assert.deepEqual(r.donors, [{ name: 'Donor' }]);
  assert.deepEqual(r.warnings, []);
});

test('warnings keep their original order when several sources come back empty', async () => {
  const r = await fetchPolitician('Jane Doe', fakes({
    fetchLegislatorsIndex: async () => null,
    fetchCongressSponsored: async () => [],
    fetchMemberCommittees: async () => [],
    collectFecDonors: async () => ({ donors: [], error: 'schedule_a: synthetic' }),
  } as Partial<PoliticianFetchDeps>));
  assert.deepEqual(r?.warnings, [
    'legislators-current: no entry for X000001',
    'Congress.gov: no sponsored bills for X000001',
    'committee-membership: no committee assignments for X000001',
    'OpenFEC: no donor data for "Jane Doe" — schedule_a: synthetic',
  ]);
});

test('an official vote failure still fails the whole fetch', async () => {
  const failure = new Error('synthetic incomplete_window');
  await assert.rejects(
    () => fetchPolitician('Jane Doe', fakes({ collectOfficialVotes: async () => { throw failure; } } as Partial<PoliticianFetchDeps>)),
    e => e === failure,
  );
});

test('identity and member lookup failures stop before any source is fetched', async () => {
  const log: string[] = [];
  assert.equal(await fetchPolitician('Nobody', fakes({ resolveMember: async () => ({ ok: false, reason: 'unresolved' }) } as any, log)), null);
  assert.equal(await fetchPolitician('Jane Doe', fakes({ fetchCongressMember: async () => null } as any, log)), null);
  assert.deepEqual(log, []);
});
