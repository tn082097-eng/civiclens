/**
 * One-off loader: walks pipeline task dirs, takes the latest approved
 * researcher.json per member, populates the DuckDB schema.
 *
 * Idempotent — re-running upserts. Connection-mapper.json is intentionally
 * NOT loaded (the new world derives shared donors from a SQL view).
 *
 * Usage:
 *   npx tsx db/load-from-tasks.ts            # load all latest-approved
 *   npx tsx db/load-from-tasks.ts --reset    # truncate then load
 */

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ZodTypeAny } from 'zod';
import type { DuckDBConnection } from '@duckdb/node-api';
import { applySchema, getDb } from './init.js';
import { committeeCanonical } from './load-bill-committees.js';
import { PIPE_DIR } from '../lib/paths.js';
import {
  ResearcherArtifactSchema, FinalReviewReportSchema, SummarizerOutputSchema, VoteSchema, VoteCoverageSchema,
  TradeAnalystOutputSchema, PredictorOutputSchema,
} from '../lib/schemas.js';

interface TaskPick {
  taskId: string;
  taskDir: string;
  memberName: string;
  updatedAt: number;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function findLatestApproved(): TaskPick[] {
  const taskDirs = readdirSync(PIPE_DIR).filter(d => d.startsWith('task-'));
  const byMember = new Map<string, TaskPick>();
  for (const t of taskDirs) {
    const dir = resolve(PIPE_DIR, t);
    const stateFile = resolve(dir, 'state.json');
    const finalFile = resolve(dir, 'final-review.json');
    if (!existsSync(stateFile) || !existsSync(finalFile)) continue;
    let state: any, final: any;
    try {
      state = JSON.parse(readFileSync(stateFile, 'utf-8'));
      final = parseArtifact(finalFile, FinalReviewReportSchema, 'final-review');
    } catch (e: any) {
      if (String(e?.message).startsWith('artifact validation failed')) {
        console.warn(`skipping ${t}: ${e.message}`);
      }
      continue;
    }
    if (!final.readyToApply) continue;
    const name = state?.target?.name;
    if (!name) continue;
    const updatedAt = new Date(state.updatedAt ?? 0).getTime();
    const prev = byMember.get(name);
    if (!prev || updatedAt > prev.updatedAt) {
      byMember.set(name, { taskId: t, taskDir: dir, memberName: name, updatedAt });
    }
  }
  return [...byMember.values()];
}

// Mirrors normalizeDonorName() in agents/pipeline.ts — keep these in lockstep
// or shared-donor matches will diverge between the JS mapper and SQL.
export function canonicalDonor(raw: string): string {
  return (raw ?? '')
    .toUpperCase()
    .replace(/\b(JR|SR|II|III|IV|ESQ|PHD|MD)\b\.?/g, '')
    .replace(/[.,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * JSON.parse + schema check for direct artifact reads (PR 2 typed reads).
 * Validates but returns the RAW object — same rationale as readPipe in
 * agents/shared.ts: Zod stripping/defaults would change what loaders see.
 */
function parseArtifact(path: string, schema: ZodTypeAny, label: string): any {
  const raw = JSON.parse(readFileSync(path, 'utf-8'));
  const result = schema.safeParse(raw);
  if (!result.success) {
    const first = result.error.issues[0];
    const field = first && first.path.length ? first.path.join('.') : '(root)';
    throw new Error(`artifact validation failed: ${label} at ${path} field=${field} — ${first?.message ?? 'unknown'}`);
  }
  return raw;
}

function voteIdFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  // https://www.govtrack.us/congress/votes/119-2026/h137  ->  119-2026/h137
  const m = url.match(/\/votes\/([^/]+\/\w+)/);
  return m?.[1] ?? null;
}

/** All validation errors are reported before any member write is attempted. */
export class VoteBatchError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid vote batch: ${problems.join('; ')}`);
    this.name = 'VoteBatchError';
  }
}
export interface VoteBatchPlan {
  memberId: string;
  mode: 'preserve' | 'legacy' | 'official';
  rows: Array<{
    voteId: string;
    date: string | null;
    question: string | null;
    position: string | null;
    billId: string | null;
    category: string | null;
    partyPosition: string | null;
    billNumber: string | null;
    sourceUrl: string | null;
  }>;
}
export function planVoteBatch(memberId: string, votes: unknown, coverage?: unknown): VoteBatchPlan {
  const problems: string[] = [];
  if (!memberId)
    problems.push('member identity is required');
  if (!Array.isArray(votes))
    throw new VoteBatchError([...problems, 'votes must be an array']);
  const officialCount = votes.filter(v => v && typeof v === 'object' && v.rollKey !== undefined).length;
  if (officialCount && officialCount !== votes.length)
    problems.push('mixed official and legacy rows');
  let official = officialCount > 0;
  if (coverage !== undefined) {
    const checked = VoteCoverageSchema.safeParse(coverage);
    if (!checked.success)
      problems.push(...checked.error.issues.map(i => `coverage ${i.path.join('.')}: ${i.message}`));
    else {
      if (checked.data.recorded !== votes.length)
        problems.push('coverage recorded count differs from batch');
      for (const v of votes)
        if (v?.chamber !== checked.data.chamber)
          problems.push('coverage chamber differs from vote row');
    }
    if (votes.length === 0)
      official = true;
    else if (!officialCount)
      problems.push('official coverage supplied for legacy rows');
  }
  const rows: VoteBatchPlan['rows'] = [];
  const seen = new Set<string>();
  votes.forEach((v: any, index: number) => {
    const checked = VoteSchema.safeParse(v);
    if (!checked.success) {
      problems.push(...checked.error.issues.map(i => `row ${index} ${i.path.join('.')}: ${i.message}`));
      return;
    }
    const voteId = official ? v.rollKey : voteIdFromUrl(v.sourceUrl);
    if (!voteId)
      return; // historical id-less rows were not persisted
    if (official && seen.has(voteId))
      problems.push(`row ${index}: duplicate rollKey ${voteId}`);
    seen.add(voteId);
    rows.push({
      voteId, date: asDate(v.date), question: official ? v.question : (v.billTitle ?? v.question ?? null), position: v.vote ?? v.position ?? null,
      billId: official && v.resolution.outcome === 'resolved_bill' ? v.resolution.billId : null,
      category: v.category ?? null, partyPosition: v.partyPosition ?? null, billNumber: v.billNumber ?? null, sourceUrl: v.sourceUrl ?? null
    });
  });
  if (problems.length)
    throw new VoteBatchError(problems);
  return { memberId, mode: official ? 'official' : votes.length ? 'legacy' : 'preserve', rows };
}
/** Rows per multi-row vote INSERT; keeps each statement's parameter list modest. */
export const VOTE_INSERT_CHUNK = 500;
/** Replace votes atomically. Official rows own linkage; only legacy rows restore it. */
export async function applyVoteBatch(conn: DuckDBConnection, memberId: string, plan: VoteBatchPlan, opts: {
  fetchedAt?: string;
} = {}): Promise<number> {
  if (plan.memberId !== memberId)
    throw new VoteBatchError(['plan member differs from target']);
  if (plan.mode === 'preserve')
    return 0;
  const fetchedAt = opts.fetchedAt ?? new Date().toISOString();
  await conn.run('BEGIN TRANSACTION');
  try {
    if (plan.mode === 'legacy')
      await conn.run(`CREATE OR REPLACE TEMP TABLE _vote_link AS
      SELECT vote_id,bill_id FROM votes WHERE member_id=? AND bill_id IS NOT NULL`, [memberId]);
    await conn.run('DELETE FROM votes WHERE member_id=?', [memberId]);
    // One statement per chunk instead of one round trip per vote. Later rows win on
    // a repeated vote id, as the old row-by-row INSERT OR REPLACE did (legacy only).
    const rows = [...new Map(plan.rows.map(r => [r.voteId, r] as const)).values()];
    for (let start = 0; start < rows.length; start += VOTE_INSERT_CHUNK) {
      const chunk = rows.slice(start, start + VOTE_INSERT_CHUNK);
      await conn.run(`INSERT OR REPLACE INTO votes
      (member_id,vote_id,date,question,position,bill_id,category,party_position,bill_number,source_url,fetched_at)
      VALUES ${chunk.map(() => '(?,?,?,?,?,?,?,?,?,?,?)').join(',')}`,
        chunk.flatMap(row => [memberId, row.voteId, row.date, row.question, row.position, row.billId, row.category, row.partyPosition, row.billNumber, row.sourceUrl, fetchedAt]));
    }
    if (plan.mode === 'legacy') {
      await conn.run(`UPDATE votes SET bill_id=_vote_link.bill_id FROM _vote_link
        WHERE votes.member_id=? AND votes.vote_id=_vote_link.vote_id AND votes.bill_id IS NULL`, [memberId]);
      await conn.run('DROP TABLE _vote_link');
    }
    await conn.run('COMMIT');
  }
  catch (error) {
    await conn.run('ROLLBACK');
    throw error;
  }
  return plan.rows.length;
}

function billIdFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  // https://www.congress.gov/bill/119th-congress/house-bill/4  ->  119/hr/4
  const m = url.match(/\/bill\/(\d+)\w+-congress\/([^/]+)\/(\d+)/);
  if (!m) return null;
  const chamberPrefix = m[2].startsWith('house') ? 'hr' : m[2].startsWith('senate') ? 's' : m[2];
  return `${m[1]}/${chamberPrefix}/${m[3]}`;
}

function asDate(s: string | undefined | null): string | null {
  if (!s) return null;
  // accept YYYY-MM-DD or YYYY-MM-DDTHH:...
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m?.[1] ?? null;
}

function asInt(v: any): number | null {
  if (v === null || v === undefined) return null;
  const n = parseInt(String(v), 10);
  return Number.isFinite(n) ? n : null;
}

// ─── Loaders per table ──────────────────────────────────────────────────────

/**
 * Donor rows worth writing: named, canonicalisable entries only.
 *
 * The donor write is "latest fetch wins", but only when the fetch actually
 * returned rows. An empty `donors` array is ambiguous — it means either
 * "genuinely no donors" or "the OpenFEC call failed" (no committee for the
 * candidate ID, rate limit, transient 5xx). Deleting on empty turns a soft
 * upstream failure into permanent local data loss: observed 2026-07-28, when a
 * research refresh wiped a member's 100 donor rows after OpenFEC returned
 * "no committee for candidate H2FL22080".
 *
 * Preserving on empty is the safe asymmetry. A stale donor set is visibly
 * dated (via `fetched_at`) and self-heals on the next good fetch; a deleted
 * one is neither. Callers therefore clear existing rows only when this returns
 * a non-empty list.
 */
export function usableDonors(donors: unknown): any[] {
  if (!Array.isArray(donors)) return [];
  return donors.filter((dn: any) => dn?.name && canonicalDonor(dn.name));
}

export async function loadOne(pick: TaskPick, opts: {conn?:DuckDBConnection} = {}): Promise<{ donors: number; votes: number; bills: number; committees: number; controversies: number }> {
  const conn = opts.conn ?? await getDb();
  const researcherPath = resolve(pick.taskDir, 'researcher.json');
  if (!existsSync(researcherPath)) return { donors: 0, votes: 0, bills: 0, committees: 0, controversies: 0 };
  const r = parseArtifact(researcherPath, ResearcherArtifactSchema, 'researcher');
  const d = r.data ?? {};
  const memberId = d.id;
  const votePlan = planVoteBatch(memberId, d.votes, d.voteCoverage);
  if (!memberId) return { donors: 0, votes: 0, bills: 0, committees: 0, controversies: 0 };

  const fetchedAt = r.fetchedAt ?? new Date().toISOString();
  const bioSummary = typeof d.bio === 'string' ? d.bio : (d.bio?.summary ?? null);
  const bioSourceUrl = typeof d.bio === 'object' ? (d.bio?.sourceUrl ?? null) : null;

  // members
  // Invariant (see docs/db-state-contract.md): members.chamber ∈ {'house','senate'} ∪ {NULL},
  // canonical lowercase. Normalize + VALIDATE the domain here at the sole write boundary so no
  // upstream fetcher can reintroduce Title-case (which breaks the case-sensitive comparisons in
  // queries.ts / load-senate-ptr.ts) or a garbage value. Fail loud, never silently coerce.
  const chamber = d.chamber ? String(d.chamber).toLowerCase() : null;
  if (chamber !== null && chamber !== 'house' && chamber !== 'senate') {
    throw new Error(
      `members.chamber invariant violated for "${memberId}": expected 'house' | 'senate' | null, got ${JSON.stringify(d.chamber)}`,
    );
  }
  await conn.run(
    // Explicit conflict target required: members now has a second unique
    // constraint (idx_members_bioguide_id), so bare INSERT OR REPLACE throws.
    `INSERT INTO members
     (member_id, name, party, chamber, state, district, role, in_office,
      first_elected_year, bioguide_id, fec_candidate_id, bio_summary, bio_source_url, fetched_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT (member_id) DO UPDATE SET
       name = EXCLUDED.name, party = EXCLUDED.party, chamber = EXCLUDED.chamber,
       state = EXCLUDED.state,
       -- A stale task JSON (pre-district researcher output) must not clobber a
       -- known district back to NULL; legislators YAML is the identity source.
       district = COALESCE(EXCLUDED.district, members.district), role = EXCLUDED.role,
       in_office = EXCLUDED.in_office, first_elected_year = EXCLUDED.first_elected_year,
       bioguide_id = EXCLUDED.bioguide_id, fec_candidate_id = EXCLUDED.fec_candidate_id,
       bio_summary = EXCLUDED.bio_summary, bio_source_url = EXCLUDED.bio_source_url,
       fetched_at = EXCLUDED.fetched_at`,
    [
      memberId, d.name, d.party ?? null, chamber, d.state ?? null,
      d.district ?? null, d.role ?? null, d.inOffice ?? null,
      asInt(d.firstElectedYear), d.bioguideId ?? null, d.fecCandidateId ?? null,
      bioSummary, bioSourceUrl, fetchedAt,
    ]
  );

  const fetchedDonors = usableDonors(d.donors);
  if (fetchedDonors.length > 0) {
    await conn.run(`DELETE FROM donors WHERE member_id = ?`, [memberId]);
  }
  let donorCount = 0;
  for (const dn of fetchedDonors) {
    const canonical = canonicalDonor(dn.name)!;
    await conn.run(
      `INSERT OR REPLACE INTO donors
       (member_id, donor_name, donor_canonical, donor_type, amount, latest_date,
        cycles, source, source_url, confidence, fetched_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [
        memberId, dn.name, canonical, dn.type ?? null,
        Number(dn.amount ?? 0), asDate(dn.date),
        null, // cycles array not yet propagated from researcher
        dn.source ?? null, dn.sourceUrl ?? null,
        Number.isFinite(dn.confidence) ? dn.confidence : null,
        fetchedAt,
      ]
    );
    donorCount++;
  }

  const voteCount = await applyVoteBatch(conn, memberId, votePlan, {fetchedAt});

  // bills — task data carries only sponsored bills; cosponsor rows are owned
  // by db/load-cosponsored.ts and must not be clobbered by a re-sync.
  await conn.run(
    `DELETE FROM bills WHERE member_id = ? AND sponsor_role IS DISTINCT FROM 'cosponsor'`,
    [memberId]
  );
  let billCount = 0;
  for (const b of d.bills ?? []) {
    const billId = billIdFromUrl(b.sourceUrl) ?? b.billId ?? null;
    if (!billId) continue;
    await conn.run(
      `INSERT OR REPLACE INTO bills
       (member_id, bill_id, title, status, sponsor_role, introduced_at, source_url, fetched_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      [
        memberId, billId, b.title ?? b.billTitle ?? null, b.status ?? null,
        b.sponsorRole ?? null, asDate(b.introducedAt), b.sourceUrl ?? null, fetchedAt,
      ]
    );
    billCount++;
  }

  // committees
  await conn.run(`DELETE FROM committees WHERE member_id = ?`, [memberId]);
  let committeeCount = 0;
  for (const c of d.committees ?? []) {
    if (!c?.name) continue;
    await conn.run(
      `INSERT OR REPLACE INTO committees
       (member_id, committee_name, committee_canonical, role, source_url, fetched_at)
       VALUES (?,?,?,?,?,?)`,
      [memberId, c.name, committeeCanonical(c.name), c.role ?? null, c.sourceUrl ?? null, fetchedAt]
    );
    committeeCount++;
  }

  // controversies
  await conn.run(`DELETE FROM controversies WHERE member_id = ?`, [memberId]);
  let contCount = 0;
  for (const co of d.controversies ?? []) {
    if (!co?.topic && !co?.title) continue;
    const topic = co.topic ?? co.title;
    await conn.run(
      `INSERT OR REPLACE INTO controversies
       (member_id, topic, summary, date, source, source_url, fetched_at)
       VALUES (?,?,?,?,?,?,?)`,
      [memberId, topic, co.summary ?? null, asDate(co.date), co.source ?? null, co.sourceUrl ?? null, fetchedAt]
    );
    contCount++;
  }

  // pipeline_runs
  let final: any = null;
  try { final = parseArtifact(resolve(pick.taskDir, 'final-review.json'), FinalReviewReportSchema, 'final-review'); }
  catch (e: any) { if (String(e?.message).startsWith('artifact validation failed')) console.warn(e.message); }
  let summary: string | null = null;
  try {
    const s = parseArtifact(resolve(pick.taskDir, 'summarizer.json'), SummarizerOutputSchema, 'summarizer');
    // Summarizer writes bio/keyFacts/neutralNarrative — there is no `summary`
    // field, so the old `s.summary ?? s.text` read left this column NULL forever.
    summary = s.neutralNarrative ?? s.bio ?? null;
  } catch (e: any) { if (String(e?.message).startsWith('artifact validation failed')) console.warn(e.message); }
  await conn.run(
    `INSERT OR REPLACE INTO pipeline_runs
     (task_id, member_id, started_at, finished_at, approved, reviewer_decision, reviewer_notes, summary_text, report_html_path, errors)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [
      pick.taskId, memberId, new Date(pick.updatedAt).toISOString(),
      new Date(pick.updatedAt).toISOString(),
      final?.readyToApply ?? null, final?.decision ?? null,
      typeof final?.notes === 'string' ? final.notes : (final?.notes ? JSON.stringify(final.notes) : null),
      summary, null, null,
    ]
  );

  // trade_activity — from trade-analyst.json, but ONLY for approved runs.
  // The narrative is the one pipeline-authored text the site renders; writing it
  // before the Final Reviewer gate (or for rejected runs) would let text that
  // failed the neutrality check ship anyway. Deterministic facts (members,
  // votes, donors, bills above) are gated by the Data Checker, not this.
  try {
    const taPath = resolve(pick.taskDir, 'trade-analyst.json');
    if (existsSync(taPath) && final?.readyToApply === true) {
      const ta = parseArtifact(taPath, TradeAnalystOutputSchema, 'trade-analyst');
      const narrative: string | null = ta?.tradeNarrative ?? null;
      if (narrative && narrative !== 'N/A') {
        await conn.run(
          `UPDATE members SET trade_activity = ? WHERE member_id = ?`,
          [narrative, memberId],
        );
      }
    }
  } catch (e: any) {
    if (String(e?.message).startsWith('artifact validation failed')) console.warn(e.message);
    /* non-fatal */
  }

  // predictions
  try {
    const p = parseArtifact(resolve(pick.taskDir, 'predictor.json'), PredictorOutputSchema, 'predictor');
    const models = p.models ?? p.results ?? [];
    if (Array.isArray(models)) {
      await conn.run(`DELETE FROM predictions WHERE task_id = ?`, [pick.taskId]);
      for (const m of models) {
        await conn.run(
          `INSERT OR REPLACE INTO predictions
           (task_id, member_id, model, brier_score, log_loss, accuracy, train_count, test_count, best_model, run_at)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [
            pick.taskId, memberId, m.name ?? m.model ?? 'unknown',
            m.brier ?? m.brierScore ?? null,
            m.logLoss ?? null, m.accuracy ?? null,
            m.trainCount ?? p.trainCount ?? null, m.testCount ?? p.testCount ?? null,
            !!m.best, new Date(pick.updatedAt).toISOString(),
          ]
        );
      }
    }
  } catch (e: any) { if (String(e?.message).startsWith('artifact validation failed')) console.warn(e.message); }

  return { donors: donorCount, votes: voteCount, bills: billCount, committees: committeeCount, controversies: contCount };
}

// ─── Reset (optional) ───────────────────────────────────────────────────────

async function reset(): Promise<void> {
  const conn = await getDb();
  for (const t of ['donors','votes','bills','committees','controversies','pfd_transactions','pipeline_runs','predictions','members']) {
    await conn.run(`DELETE FROM ${t}`);
  }
}

// ─── Main ──────────────────────────────────────────────────────────────────

async function main() {
  await applySchema();
  if (process.argv.includes('--reset')) {
    await reset();
    console.log('reset: all tables truncated');
  }
  const picks = findLatestApproved();
  console.log(`found ${picks.length} approved task(s)`);
  let totals = { members: 0, donors: 0, votes: 0, bills: 0, committees: 0, controversies: 0 };
  for (const p of picks) {
    const c = await loadOne(p);
    totals.members++;
    totals.donors += c.donors;
    totals.votes += c.votes;
    totals.bills += c.bills;
    totals.committees += c.committees;
    totals.controversies += c.controversies;
    console.log(`  ✓ ${p.memberName.padEnd(26)} donors=${c.donors} votes=${c.votes} bills=${c.bills} cmtes=${c.committees}`);
  }
  console.log(`\nloaded: ${totals.members} members, ${totals.donors} donors, ${totals.votes} votes, ${totals.bills} bills, ${totals.committees} committees`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
}
