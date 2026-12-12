// SYNTHETIC researcher artifacts; real loadOne on a temp DuckDB only.
// Batch runs sync several members at once. Each member's sync must run on its
// own connection (db/sync-task.ts → withConnection); on one shared connection
// the vote transactions collide and every member loses its votes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { applySchemaTo, insertMember } from './__testkit__/temp-db.js';
import { loadOne } from './load-from-tasks.js';

const MEMBERS = ['member-a', 'member-b', 'member-c'];
const ROLLS = 200;

function vote(roll: number) {
  return { billTitle: 'H R 29: Test bill', vote: 'yea', rawPosition: 'Yea', date: '2025-01-07', source: 'clerk.house.gov', sourceUrl: `https://clerk.house.gov/evs/2025/roll${String(roll).padStart(3, '0')}.xml`, sourceSha256: 'a'.repeat(64), confidence: 1, rollKey: `119-2025/h${roll}`, chamber: 'house', congress: 119, session: 1, roll, question: 'On Passage', resolution: { outcome: 'resolved_bill', billId: '119-hr-29', subtype: null, amendment: null, reason: null } };
}
function artifact(id: string) {
  const votes = Array.from({ length: ROLLS }, (_, i) => vote(i + 1));
  return { source: 'congress.gov', fetchedAt: '2026-10-16T12:00:00.000Z', target: { name: id, type: 'politician' }, warnings: [], data: { id, name: id, party: 'Independent', state: 'TX', chamber: 'house', role: 'Representative', bio: 'A synthetic biography used only for isolated contract tests.'.repeat(2), inOffice: true, bills: [], votes, donors: [], controversies: [], connections: [] } };
}
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'civiclens-concurrency-'));
  const instance = await DuckDBInstance.create(join(dir, 'test.duckdb'));
  const conn = await instance.connect();
  await applySchemaTo(conn);
  const picks = [];
  for (const id of MEMBERS) {
    await insertMember(conn, { memberId: id, name: id, chamber: 'house' });
    const taskDir = join(dir, `task-${id}`);
    mkdirSync(taskDir);
    writeFileSync(join(taskDir, 'researcher.json'), JSON.stringify(artifact(id)));
    picks.push({ taskId: `task-${id}`, taskDir, memberName: id, updatedAt: 0 });
  }
  const counts = async () => (await (await conn.run('SELECT member_id, count(*)::INTEGER AS n FROM votes GROUP BY 1 ORDER BY 1')).getRowObjects());
  return { instance, conn, picks, counts, cleanup: () => { conn.closeSync(); instance.closeSync(); rmSync(dir, { recursive: true, force: true }); } };
}

test('members synced at the same time on their own connections all keep their votes', async () => {
  const s = await setup();
  try {
    for (let round = 0; round < 2; round++) {
      const results = await Promise.all(s.picks.map(async pick => {
        const own = await s.instance.connect();
        try { return await loadOne(pick, { conn: own }); }
        finally { own.closeSync(); }
      }));
      assert.deepEqual(results.map(r => r.votes), [ROLLS, ROLLS, ROLLS]);
    }
    assert.deepEqual(await s.counts(), MEMBERS.map(member_id => ({ member_id, n: ROLLS })));
  }
  finally { s.cleanup(); }
});

test('the old shared connection loses votes when members sync at the same time', async () => {
  const s = await setup();
  try {
    const results = await Promise.allSettled(s.picks.map(pick => loadOne(pick, { conn: s.conn })));
    assert.ok(results.some(r => r.status === 'rejected'), 'expected the shared transaction to collide');
    await s.conn.run('ROLLBACK').catch(() => {});
    const saved = (await s.counts()).reduce((n, r: any) => n + r.n, 0);
    assert.ok(saved < ROLLS * MEMBERS.length, 'some member lost votes on the shared connection');
  }
  finally { s.cleanup(); }
});
