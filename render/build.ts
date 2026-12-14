/**
 * CivicLens static-site generator.
 *
 * Reads from DuckDB (the source of truth post-migration) and writes a small
 * static site to ~/Developer/civiclens/site/. No framework — single Node entry,
 * inline CSS, XSS-safe by construction (every dynamic value goes through esc()
 * or is built via DOM-style child appends; no string concatenation into HTML).
 *
 * Pages:
 *   site/index.html          — corpus overview + closest-trades feed
 *   site/network.html        — co-sponsorship network (D3 force graph + edge table)
 *   site/members/<id>.html   — per-member: bio, glance, timeline, trades×votes, donors, outside spending, co-sponsorship
 *
 * Usage:
 *   npx tsx render/build.ts
 *   npx tsx agents/pipeline.ts --render
 */

import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDb } from '../db/init.js';
import {
  findSharedDonors,
  findSuspiciousTrades,
  suspiciousTradesCorpus,
  memberTradeSummary,
  cosponsorNetwork,
  tradeBillNexus,
  type TradeNearVote,
  type NexusRow,
} from '../db/queries.js';
import { BROAD_MARKET_ETFS } from '../pipeline/patterns/_filters.js';
import { fetchSuperPacIE } from '../lib/fec-ie.js';
import type { SuperPacIEReport, SuperPacIE, SuperPacFunder } from '../lib/types.js';
import type { ThemeGapReceipts } from '../lib/schemas.js';
import { SITE_DIR } from '../lib/paths.js';
import {
  assembleMemberBody, sectionShell,
  renderMoneyVotesSection, renderStoredTradeActivity,
  type MoneyVotesData, type MoneyVotesTheme,
} from './member-sections.js';
import { DONOR_SQL, SPONSORED_SQL } from '../pipeline/patterns/donor-sector-vote-alignment.js';
import { loadThemeGapsOrSentinel } from './load-artifacts.js';
import { renderLanding, type PublishedManifest } from './landing.js';
import { outsideSpendingEmptyShell } from './empty-shells.js';
import { orderIeCycles, ieCycleLabel, ieFetchOutcome, ieUnavailableNote } from './ie-cycles.js';

const OUT_DIR = SITE_DIR;
const MEMBERS_DIR = resolve(OUT_DIR, 'members');

// ─── HTML helpers (XSS-safe) ────────────────────────────────────────────────

export function esc(s: unknown): string {
  if (s === null || s === undefined) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * JSON.stringify for embedding inside an inline <script> block.
 * Escapes <, >, and U+2028/U+2029 so the payload can never close the
 * script element, open an HTML comment, or break JS string parsing.
 * Output remains valid JSON (JSON.parse round-trips).
 */
export function safeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * URL allowlist for href attributes fed by external data (source_url etc.).
 * Permits absolute http/https and same-page #anchors; everything else
 * (javascript:, data:, vbscript:, protocol-relative //, garbage) collapses
 * to the fallback. esc() at the call site still handles attribute quoting:
 * the pattern is always href="${esc(safeUrl(x))}".
 */
export function safeUrl(url: unknown, fallback = '#'): string {
  if (url === null || url === undefined) return fallback;
  const s = String(url);
  if (/^#[\w-]*$/.test(s)) return s;
  if (/^https?:\/\//i.test(s)) return s;
  return fallback;
}

/** Internal member-page link from a DB slug. Anything but [a-z0-9-] collapses to '#'. */
export function memberHref(id: unknown, prefix = ''): string {
  const s = String(id ?? '');
  return /^[a-z0-9-]+$/.test(s) ? `${prefix}${s}.html` : '#';
}

// ─── Theme-gap receipts section (deterministic — ADR 0001, no LLM prose) ──────

const fmtN = (n: number) => n.toLocaleString('en-US');
const RECEIPT_CARD_CAP = 20;
const RECEIPT_HISTOGRAM_BINS = 20; // 0.05-wide bins; first bin is the 1-in-20 tail.

function renderReceiptDistribution(a: ThemeGapReceipts): string {
  const scores = a.receipts
    .map(r => r.pPair)
    .filter((p): p is number => p !== null)
    .sort((x, y) => x - y);
  if (scores.length === 0) return '';

  const bins = Array.from({ length: RECEIPT_HISTOGRAM_BINS }, () => 0);
  for (const score of scores) {
    bins[Math.min(RECEIPT_HISTOGRAM_BINS - 1, Math.floor(score * RECEIPT_HISTOGRAM_BINS))]++;
  }
  const observed = scores.filter(p => p < 0.05).length;
  const expected = scores.length * 0.05;
  // A two-standard-deviation envelope keeps "consistent" meaningful instead
  // of reserving it for the almost-impossible exact equality observed=expected.
  const ordinaryVariation = 2 * Math.sqrt(scores.length * 0.05 * 0.95);
  const verdict = observed < expected - ordinaryVariation
    ? 'Fewer than chance predicts.'
    : observed > expected + ordinaryVariation
    ? 'More than chance predicts.'
    : 'Consistent with chance.';
  const median = scores[Math.floor(scores.length / 2)];
  const maxBin = Math.max(...bins, 1);
  const chartWidth = 480;
  const chartHeight = 72;
  const gap = 2;
  const barWidth = chartWidth / RECEIPT_HISTOGRAM_BINS;
  const bars = bins.map((count, i) => {
    const height = Math.max(1, Math.round((count / maxBin) * 52));
    const x = Math.round(i * barWidth + gap / 2);
    const y = chartHeight - height;
    const rare = i === 0 && observed > expected ? ' rare' : '';
    return `<rect class="hist-bar${rare}" x="${x}" y="${y}" width="${Math.max(1, Math.floor(barWidth - gap))}" height="${height}"/>`;
  }).join('');

  return `<div class="receipt-distribution">` +
    `<p class="distribution-meta">${fmtN(scores.length)} scored pairs across this member's own shuffled calendars.</p>` +
    `<svg class="receipt-histogram" viewBox="0 0 ${chartWidth} ${chartHeight}" role="img" ` +
    `aria-label="Distribution of ${fmtN(scores.length)} shuffled-calendar comparisons from zero to one">${bars}</svg>` +
    `<p class="distribution-axis"><span>shorter gap</span><span>typical pair: ${median.toFixed(2)}</span><span>longer gap</span></p>` +
    `<p class="distribution-verdict">About ${fmtN(Math.round(expected))} pairs this close would be expected by chance. ` +
    `Observed: ${fmtN(observed)}. <strong>${verdict}</strong></p></div>`;
}

/**
 * Render the ThemeGapReceipts artifact as a static HTML section: a coverage
 * strip stating the linked/total vote split and the disclosed/mappable/matched
 * trade counts, followed by receipt cards. All four states render explicit
 * copy — insufficient-data and low-power carry a band banner, zero receipts
 * renders an empty state, and ranked shows p-values. Never silent omission.
 * Every interpolated artifact string goes through esc().
 */
export function renderReceiptsSection(a: ThemeGapReceipts): string {
  const cov = `<p class="coverage">` +
    `${fmtN(a.coverage.votesBillLinked)} of ${fmtN(a.coverage.votesTotal)} roll-call votes are linked to a ` +
    `specific bill in this snapshot. ` +
    `${fmtN(a.disclosedTradeCount)} disclosed trades · ${fmtN(a.tradeCount)} theme-mappable · ` +
    `${fmtN(a.receipts.length)} theme-matched receipts.</p>`;

  if (a.receipts.length === 0) {
    return `<section class="receipts" id="sec-receipts"><h2>Trade–vote timing</h2>${cov}` +
      `<p class="empty">No theme-matched trade→vote pairs on record for this member.</p></section>`;
  }
  const distribution = renderReceiptDistribution(a);
  const cards = a.receipts.slice(0, RECEIPT_CARD_CAP);
  const capNote = a.receipts.length > RECEIPT_CARD_CAP
    ? `<p class="receipt-cap">Showing the ${fmtN(RECEIPT_CARD_CAP)} ` +
      `${a.band === 'ranked' ? 'shortest-gap' : 'recorded'} pairs of ${fmtN(a.receipts.length)}. ` +
      `The full distribution is above.</p>`
    : '';
  if (a.band === 'insufficient-data') {
    const banner = `<p class="band">Timing score unavailable — ${a.tradeCount} disclosed trades ` +
      `(minimum 5). Receipts below are shown for the record, unranked.</p>`;
    return `<section class="receipts" id="sec-receipts"><h2>Trade–vote timing</h2>${cov}${banner}${distribution}${capNote}` +
      cards.map(receiptCard).join('') + `</section>`;
  }
  const banner = a.band === 'low-power'
    ? `<p class="band">Low statistical power — ${a.tradeCount} disclosed trades. Timing shown but not ranked.</p>`
    : '';
  return `<section class="receipts" id="sec-receipts"><h2>Trade–vote timing</h2>${cov}${banner}${distribution}${capNote}` +
    cards.map(receiptCard).join('') + `</section>`;
}

function receiptCard(r: ThemeGapReceipts['receipts'][number]): string {
  const rarity = r.pPair === null
    ? ''
    : r.pPair < 0.05
    ? ` · <span class="rarity rarity-rare">shorter than 19 of 20 shuffles</span>`
    : ` · <span class="rarity rarity-ordinary">consistent with chance</span>`;
  return `<article class="receipt" data-theme="${esc(r.theme)}">` +
    `<a href="${esc(safeUrl(r.tradeSourceUrl))}">${esc(r.txType)} ${esc(r.ticker)}</a> on ${esc(r.txDate)} — ` +
    `<b>${r.daysBeforeVote} days later</b> → ` +
    `<a href="${esc(safeUrl(r.voteSourceUrl))}">voted</a> on ` +
    `<a href="${esc(safeUrl(r.billSourceUrl))}">${esc(r.billTitle)}</a> (${esc(r.voteDate)})${rarity}</article>`;
}

function partyClass(party: string | null): string {
  if (!party) return 'p-none';
  if (party.startsWith('D')) return 'p-d';
  if (party.startsWith('R')) return 'p-r';
  if (party.startsWith('I')) return 'p-i';
  return 'p-none';
}

export function fmtMoney(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const v = Math.round(Number(n));
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000)     return `$${(v / 1_000).toFixed(1)}K`;
  return `$${v}`;
}

// Collapse trade-vote pairs to one row per (member × trade), with a count of
// votes within the window. Surfaces the trade once instead of N times.
interface TradeRow {
  member_id: string;
  member_name: string;
  tx_date: string | null;
  tx_type: string | null;
  asset: string | null;
  ticker: string | null;
  amount_band: string | null;
  holder: string | null;
  trade_filing_id: string;
  trade_source_url: string | null;
  vote_count: number;
  closest: TradeNearVote;                           // smallest days_abs
  closestJurisdiction: TradeNearVote | null;        // smallest days_abs where member_on_bill_committee
  example_votes: TradeNearVote[];                   // up to 3 sample votes
}

// Deterministic 0-100 intensity from the strongest pair in a TradeRow.
// Mirrors the trade-analyst scoring rubric so render weights and agent
// findings stay consistent. Output mapped to low/medium/high CSS classes.
type Intensity = 'low' | 'medium' | 'high';

function rowIntensityScore(row: TradeRow): number {
  const candidates = [row.closest, row.closestJurisdiction, ...row.example_votes].filter(Boolean) as TradeNearVote[];
  let best = 0;
  for (const v of candidates) {
    const onCmte = v.member_on_bill_committee;
    const ticker = (v as any).bill_mentions_ticker === true;
    const days = v.days_before_vote;
    let s = 0;
    if (days === 0 && onCmte) s = 100;
    else if (days === 0)      s = 90;
    else if (days <= 3 && onCmte) s = 85;
    else if (days <= 3)       s = 80;
    else if (onCmte)          s = 70;
    else                      s = 50;
    if (ticker) s += 5;  // small bump for direct ticker mention
    if (s > best) best = s;
  }
  return best;
}

function rowIntensity(row: TradeRow): Intensity {
  const s = rowIntensityScore(row);
  if (s >= 85) return 'high';
  if (s >= 70) return 'medium';
  return 'low';
}

function collapseTrades(pairs: TradeNearVote[]): TradeRow[] {
  const byTrade = new Map<string, TradeRow>();
  for (const p of pairs) {
    // Trade identity includes tx_type (repo convention: filing|date|type|
    // instrument) — a same-day purchase+sale of one ticker is two trades.
    const key = `${p.member_id}|${p.trade_filing_id}|${p.tx_date}|${p.tx_type}|${p.asset}|${p.ticker}`;
    const cur = byTrade.get(key);
    if (!cur) {
      byTrade.set(key, {
        member_id: p.member_id,
        member_name: p.member_name,
        tx_date: p.tx_date,
        tx_type: p.tx_type,
        asset: p.asset,
        ticker: p.ticker,
        amount_band: p.amount_band,
        holder: p.holder,
        trade_filing_id: p.trade_filing_id,
        trade_source_url: p.trade_source_url,
        vote_count: p.window_vote_count ?? 1,
        closest: p,
        closestJurisdiction: p.member_on_bill_committee ? p : null,
        example_votes: [p],
      });
    } else {
      // Capped queries carry the true pair count; uncapped rows are counted.
      cur.vote_count = p.window_vote_count ?? (cur.vote_count + 1);
      if (p.days_abs < cur.closest.days_abs) cur.closest = p;
      if (p.member_on_bill_committee && (!cur.closestJurisdiction || p.days_abs < cur.closestJurisdiction.days_abs)) {
        cur.closestJurisdiction = p;
      }
      if (cur.example_votes.length < 3) cur.example_votes.push(p);
    }
  }
  return [...byTrade.values()].sort((a, b) => {
    // Prefer trades with jurisdiction overlap up top (real signal), then by
    // absolute days_abs. Render-layer ordering — view stays neutral.
    const aJ = a.closestJurisdiction ? 0 : 1;
    const bJ = b.closestJurisdiction ? 0 : 1;
    if (aJ !== bJ) return aJ - bJ;
    if (a.closest.days_abs !== b.closest.days_abs) return a.closest.days_abs - b.closest.days_abs;
    return (b.tx_date ?? '').localeCompare(a.tx_date ?? '');
  });
}

// ─── Layout ─────────────────────────────────────────────────────────────────

const STYLE = `
:root {
  --bg: #14110d;
  --fg: #f5f1e8;
  --fg-dim: #a59f8e;
  --fg-muted: #6b6557;
  --line: #2e2a22;
  --accent: #f5f1e8;
  --p-d: #79b8ff;
  --p-r: #d65a5a;
  --p-i: #9aa0a6;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font: 15px/1.5 -apple-system, BlinkMacSystemFont, 'SF Pro Text', system-ui, sans-serif;
  background: var(--bg); color: var(--fg);
  font-feature-settings: 'kern' 1;
}
header h1, h2 {
  font-family: 'Charter', 'Source Serif 4', 'Iowan Old Style', Georgia, serif;
  font-weight: 600;
  letter-spacing: -0.015em;
}
.num, td.num, .tc-asset, .tc-vote-row, .vote-count, .pac-totals, .kv .v {
  font-family: 'JetBrains Mono', 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums;
}
header { padding: 24px 32px 12px; border-bottom: 1px solid var(--line); }
header h1 { margin: 0 0 4px; font-size: 20px; letter-spacing: -0.01em; }
header .sub { color: var(--fg-dim); font-size: 13px; }
header a { color: var(--accent); text-decoration: none; }
main { padding: 24px 32px 64px; max-width: 1200px; }
h2 { font-size: 19px; margin: 48px 0 14px; letter-spacing: -0.01em; }
h2:first-child { margin-top: 0; }
.lede { color: var(--fg-dim); margin: 0 0 24px; max-width: 720px; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
.table-scroll { overflow-x: auto; }
.table-scroll:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
@media (max-width: 600px) {
  main { padding-inline: 16px; overflow-wrap: anywhere; }
  main .kv { grid-template-columns: minmax(0, 1fr) minmax(0, 2fr); }
  main .tc-asset { min-width: 0; }
}
th, td { padding: 6px 10px; text-align: left; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--fg-dim); font-weight: 500; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; }
tbody tr:hover { background: rgba(255,255,255,0.02); }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.dim { color: var(--fg-dim); }
.muted { color: var(--fg-muted); }
.tag { display: inline-block; padding: 1px 6px; border-radius: 3px; font-size: 11px; line-height: 1.5; border: 1px solid var(--line); }
.tag.p-d { color: var(--p-d); border-color: var(--p-d); }
.tag.p-r { color: var(--p-r); border-color: var(--p-r); }
.tag.p-i { color: var(--p-i); border-color: var(--p-i); }
.tag.same-day { color: var(--accent); border-color: var(--accent); }
.tag.jurisdiction { color: #f7c948; border-color: #f7c948; background: rgba(247, 201, 72, 0.06); cursor: help; }
.tag.holder-spouse { color: #c585e0; border-color: #c585e0; }
.tag.holder-joint  { color: #79b8ff; border-color: #79b8ff; }
.tag.holder-self   { color: #9aa0a6; }
a.member { color: var(--fg); text-decoration: none; border-bottom: 1px solid var(--line); }
a.member:hover { border-bottom-color: var(--accent); color: var(--accent); }
.kv { display: grid; grid-template-columns: 200px 1fr; gap: 6px 16px; margin: 12px 0 24px; font-size: 13px; }
.kv .k { color: var(--fg-dim); }
.notice { padding: 10px 14px; background: rgba(121, 184, 255, 0.06); border: 1px solid rgba(121, 184, 255, 0.2); border-radius: 4px; font-size: 13px; color: var(--fg-dim); margin-bottom: 24px; }
.coverage, .band, .receipt-cap, .distribution-meta, .distribution-axis, .distribution-verdict { color: var(--fg-dim); font-size: 13px; }
.receipt-distribution { border: 1px solid var(--line); border-radius: 4px; padding: 12px 14px; margin: 14px 0; }
.receipt-distribution p { margin: 0 0 8px; }
.receipt-distribution p:last-child { margin-bottom: 0; }
.receipt-histogram { display: block; width: 100%; max-width: 480px; height: 72px; }
.receipt-histogram .hist-bar { fill: var(--fg-dim); }
.receipt-histogram .hist-bar.rare { fill: #f7c948; }
.distribution-axis { display: flex; justify-content: space-between; max-width: 480px; font-size: 11px; }
.receipt-cap { margin: 12px 0; }
.receipt { border-left: 1px solid var(--line); padding: 7px 10px; margin-bottom: 7px; font-size: 13px; }
.rarity { color: var(--fg-dim); font-size: 11px; }
.rarity-rare { color: #f7c948; border-left: 2px solid #f7c948; padding-left: 5px; font-weight: 600; }
.rarity-ordinary { border-left: 1px solid var(--line); padding-left: 5px; }
.trade-activity { margin: 0 0 24px; }
.suspicion-badge { display: inline-block; padding: 2px 8px; border-radius: 3px; font-size: 11px; font-weight: 500; border: 1px solid var(--line); color: var(--fg-dim); }
.suspicion-badge.medium { border-color: var(--fg-dim); color: var(--fg); font-weight: 600; }
.suspicion-badge.high   { border-color: var(--fg);     color: var(--fg); font-weight: 700; }
.bar { height: 4px; background: var(--line); border-radius: 2px; overflow: hidden; display: inline-block; vertical-align: middle; width: 80px; margin-right: 6px; }
.bar > div { height: 100%; background: var(--accent); }
footer { padding: 24px 32px; color: var(--fg-muted); font-size: 12px; border-top: 1px solid var(--line); }
footer a { color: var(--fg-dim); }
.row-link { color: var(--accent); text-decoration: none; font-size: 11px; }
.row-link:hover { text-decoration: underline; }
.vote-count { display: inline-block; min-width: 22px; padding: 1px 6px; border-radius: 10px; background: var(--line); font-size: 11px; text-align: center; }
.same-day .vote-count { background: rgba(121, 184, 255, 0.15); color: var(--accent); }
.filter-bar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
.filter-input { background: var(--bg); border: 1px solid var(--line); color: var(--fg); border-radius: 4px; padding: 5px 10px; font-size: 13px; width: 280px; outline: none; }
.filter-input:focus { border-color: var(--accent); }
.filter-input::placeholder { color: var(--fg-muted); }
.filter-toggle { display: flex; align-items: center; gap: 5px; font-size: 12px; color: var(--fg-dim); cursor: pointer; user-select: none; }
.filter-toggle input { accent-color: var(--accent); cursor: pointer; }
.filter-count { font-size: 12px; color: var(--fg-muted); margin-left: auto; }
/* Trade card layout */
.trade-card { border: 1px solid var(--line); border-radius: 4px; padding: 12px 14px; margin-bottom: 10px; transition: border-color .15s; }
.trade-card:hover { border-color: #3a3e45; }
/* Intensity-mapped rendering — weight + density only. No moralizing color.
   Quiet members render quiet pages; loud members render loud pages.
   Per docs/superpowers/specs/2026-05-10-visual-identity-design.md. */
.trade-card.intensity-low    { border-left: 1px solid var(--line);    padding: 6px 12px; }
.trade-card.intensity-low .tc-asset    { font-weight: 400; font-size: 13px; }
.trade-card.intensity-medium { border-left: 2px solid var(--fg-dim);  padding: 10px 14px; padding-left: 12px; }
.trade-card.intensity-medium .tc-asset { font-weight: 500; font-size: 13px; }
.trade-card.intensity-high   { border-left: 3px solid var(--fg);      padding: 12px 16px; padding-left: 13px; }
.trade-card.intensity-high .tc-asset   { font-weight: 600; font-size: 14px; }
.trade-card .tc-header { display: flex; align-items: flex-start; gap: 10px; flex-wrap: wrap; margin-bottom: 8px; }
.trade-card .tc-asset { font-size: 14px; font-weight: 500; flex: 1; min-width: 180px; }
.trade-card .tc-meta { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; font-size: 12px; color: var(--fg-dim); }
.trade-card .tc-votes { margin-top: 6px; border-top: 1px solid var(--line); padding-top: 6px; }
.trade-card .tc-vote-row { display: flex; align-items: baseline; gap: 8px; margin-bottom: 4px; font-size: 12px; }
.trade-card .tc-vote-row:last-child { margin-bottom: 0; }
.tag.before { color: #f7c948; border-color: rgba(247,201,72,0.4); background: rgba(247,201,72,0.06); }
.tag.same-day { color: var(--accent); border-color: var(--accent); }
.tag.after { color: var(--fg-muted); border-color: var(--fg-muted); opacity: 0.7; }
.tag.bill-match { color: #4caf7d; border-color: rgba(76,175,125,0.4); background: rgba(76,175,125,0.06); cursor: help; }
.section-tabs { display: flex; gap: 0; border-bottom: 1px solid var(--line); margin-bottom: 16px; }
.section-tab { padding: 6px 14px; font: inherit; font-size: 13px; color: var(--fg-dim); background: none; border: 0; border-bottom: 2px solid transparent; margin-bottom: -1px; cursor: pointer; }
.section-tab.active { color: var(--fg); border-bottom-color: var(--accent); }
.section-tab:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.tab-panel { display: none; }
.tab-panel.active { display: block; }
.pac-totals { display: flex; gap: 16px; margin: 8px 0 4px; font-size: 13px; }
.pac-side { padding: 4px 10px; border: 1px solid var(--line); border-radius: 3px; }
.pac-side.support { color: #4caf7d; border-color: rgba(76,175,125,0.4); }
.pac-side.oppose  { color: #e07840; border-color: rgba(224,120,64,0.4); }
.pac-list { display: flex; flex-direction: column; gap: 8px; }
.pac-row { border: 1px solid var(--line); border-radius: 4px; padding: 10px 12px; }
.pac-row .pac-name { margin-bottom: 4px; }
.pac-row .pac-amount { font-size: 13px; }
.glance-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 1px; background: var(--line); border: 1px solid var(--line); border-radius: 4px; margin: 8px 0 16px; overflow: hidden; }
.glance-cell { background: var(--bg); padding: 12px 14px; }
.glance-value { font-size: 22px; font-weight: 500; color: var(--fg); line-height: 1.1; }
.glance-label { font-size: 11px; color: var(--fg-dim); margin-top: 4px; text-transform: uppercase; letter-spacing: 0.04em; }
/* Flag card (Patterns section) — weight-only, reuses .trade-card intensity tiers. No color affect. */
.flag-card .fc-why     { font-size: 14px; margin: 6px 0; }
.flag-card .fc-conf    { font-size: 13px; margin: 6px 0; }
.flag-card .fc-conf strong { font-weight: 600; }
.flag-card .fc-mech    { font-size: 12px; color: var(--fg-dim); margin: 4px 0; }
.flag-card .fc-stats   { font-size: 11px; color: var(--fg-muted); letter-spacing: 0.02em; margin: 2px 0; }
.flag-card .fc-caveat  { font-size: 12px; color: var(--fg-muted); margin-top: 6px; font-style: italic; }
.flag-card .fc-evidence{ font-size: 12px; color: var(--fg-dim); margin-top: 6px; }
.flag-card .fc-evidence .ev-kind { text-transform: uppercase; letter-spacing: 0.04em; color: var(--fg-muted); margin-right: 4px; }
.flag-card .fc-evidence .ev-chip { display: inline-block; padding: 1px 6px; margin: 1px 2px 1px 0; border: 1px solid var(--line); border-radius: 3px; font-size: 11px; color: var(--fg-dim); text-decoration: none; }
.flag-card .fc-evidence a.ev-chip:hover { border-color: var(--accent); color: var(--accent); }
/* Homepage interpretability framing */
.how-to-read { border: 1px solid var(--line); border-radius: 4px; padding: 14px 16px; margin: 12px 0 28px; }
.how-to-read ul { margin: 8px 0 0; padding-left: 18px; }
.how-to-read li { margin-bottom: 4px; font-size: 13px; color: var(--fg-dim); }
`;

const PROFILE_STYLE = `
:root { --fg-muted: #aaa28f; }
nav { display:flex; flex-wrap:wrap; gap:0 1.15rem; border-bottom:1px solid var(--line); }
nav a { display:flex; align-items:center; min-height:44px; color:var(--fg); font-size:14px; text-underline-offset:4px; }
#sec-identity { font-size:clamp(28px,4vw,40px); margin-top:24px; }
[id^="sec-"] { scroll-margin-top:16px; }
.section-tabs { flex-wrap:wrap; }
.section-tab { min-height:44px; }
@media(max-width:600px) {
  header { padding:16px; }
  main { padding-top:8px; }
  .glance-grid { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .row-link { font-size:14px; }
}
`;

export function profileNavigation(): string {
  const slots = [
    ['glance', 'Overview'], ['receipts', 'Trade timing'], ['trades', 'Trades &amp; bills'],
    ['donors', 'Donors'], ['outside-spending', 'Outside spending'], ['patterns', 'Patterns'],
  ];
  const links = slots.map(([id, label]) => `<a href="#sec-${id}">${label}</a>`);
  return `<nav aria-label="Profile sections">${links.join('')}<a href="../methodology.html">Methodology</a></nav>`;
}

function layout(title: string, breadcrumb: string, body: string, profile = false): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${STYLE}${profile ? PROFILE_STYLE : ''}</style>${profile ? `
<noscript><style>
.section-tabs, a[href="#all-trades-tab"], #tl-wrap, #tl-wrap + div, #sec-timeline + p { display:none; }
#all-trades-panel { display:block; }
</style></noscript>` : ''}
</head>
<body>
<header>
  <h1>CivicLens</h1>
  <div class="sub">${breadcrumb}</div>
</header>
<main>
${body}
</main>
<footer>
Sources include Congress.gov, House Clerk and Senate roll-call records, OpenFEC, and House and Senate trade disclosures.
</footer>
</body>
</html>`;
}

// ─── Index page ─────────────────────────────────────────────────────────────

interface MemberOverview {
  member_id: string;
  name: string;
  party: string;
  chamber: string;
  state: string;
  donor_count: number;
  vote_count: number;
  trade_count: number;
}

async function fetchOverview(): Promise<MemberOverview[]> {
  const conn = await getDb();
  const r = await conn.run(`
    SELECT m.member_id, m.name, m.party, m.chamber, m.state,
      (SELECT COUNT(*) FROM donors d WHERE d.member_id = m.member_id) AS donor_count,
      (SELECT COUNT(*) FROM votes v WHERE v.member_id = m.member_id) AS vote_count,
      (SELECT COUNT(*) FROM pfd_transactions t WHERE t.member_id = m.member_id) AS trade_count
    FROM members m
    ORDER BY m.name, m.member_id
  `);
  const rows = await r.getRowObjects() as any[];
  const seen = new Set<string>();
  const out: MemberOverview[] = [];
  for (const r of rows) {
    const rawId = String(r.member_id);
    const cid = canonId(rawId);
    if (cid !== rawId) continue; // skip alias slugs at render layer (e.g. bernard-sanders)
    if (seen.has(cid)) continue;
    seen.add(cid);
    out.push({
      member_id: cid,
      name: String(r.name),
      party: String(r.party ?? ''),
      chamber: String(r.chamber ?? ''),
      state: String(r.state ?? ''),
      donor_count: Number(r.donor_count),
      vote_count: Number(r.vote_count),
      trade_count: Number(r.trade_count),
    });
  }
  return out;
}

interface StrongestFlag {
  member_id: string;
  member_name: string;
  pattern: string;
  intensity: number;
  null_model: string | null;
  observed: number | null;
  expected: number | null;
  p_value: number | null;
  n_perm: number | null;
  citingCount: number;
}

// Corpus-wide strongest flags for the homepage. Read-only; same inline-SQL
// pattern as fetchOverview. Ordered by statistical strength then weight.
async function fetchStrongestFlags(limit = 12): Promise<StrongestFlag[]> {
  const conn = await getDb();
  const r = await conn.run(
    `SELECT ph.pattern, ph.member, m.name AS member_name, ph.intensity, ph.citing_json,
            ph.null_model, ph.observed, ph.expected, ph.p_value, ph.n_perm
       FROM pattern_hits ph
       JOIN members m ON m.member_id = ph.member
      ORDER BY ph.z_score DESC NULLS LAST, ph.intensity DESC, ph.detected_at DESC,
               ph.pattern ASC, ph.member ASC
      LIMIT ?`,
    [limit],
  );
  const rows = (await r.getRowObjects()) as any[];
  return rows.map(row => {
    let citingCount = 0;
    try { citingCount = (JSON.parse(String(row.citing_json)) as unknown[]).length; } catch { citingCount = 0; }
    return {
      member_id: String(row.member),
      member_name: String(row.member_name),
      pattern: String(row.pattern),
      intensity: Number(row.intensity),
      null_model: row.null_model ?? null,
      observed: row.observed != null ? Number(row.observed) : null,
      expected: row.expected != null ? Number(row.expected) : null,
      p_value: row.p_value != null ? Number(row.p_value) : null,
      n_perm: row.n_perm != null ? Number(row.n_perm) : null,
      citingCount,
    };
  });
}

async function buildIndex(): Promise<void> {
  const overview = await fetchOverview();
  const strongest = await fetchStrongestFlags();
  // Use the focused suspicious-trades feed: discretionary equities only,
  // before-vote direction only, 30-day window.  Cap per member so a single
  // high-volume trader (e.g. Pelosi) doesn't crowd out the rest.
  const suspicious = await suspiciousTradesCorpus(30, 2000);
  const allCollapsed = collapseTrades(suspicious);
  const PER_MEMBER_CAP = 5;
  const seen = new Map<string, number>();
  const trades: TradeRow[] = [];
  for (const t of allCollapsed) {
    const n = seen.get(t.member_id) ?? 0;
    if (n >= PER_MEMBER_CAP) continue;
    seen.set(t.member_id, n + 1);
    trades.push(t);
    if (trades.length >= 40) break;
  }

  const overviewRows = overview.map(m => `
    <tr data-name="${esc(m.name.toLowerCase())}" data-party="${esc(m.party.toLowerCase())}" data-state="${esc(m.state.toLowerCase())}" data-chamber="${esc(m.chamber.toLowerCase())}">
      <td><a class="member" href="${memberHref(m.member_id, 'members/')}">${esc(m.name)}</a></td>
      <td><span class="tag ${partyClass(m.party)}">${esc(m.party.charAt(0) || '?')}</span> <span class="dim">${esc(m.chamber)}</span> <span class="muted">${esc(m.state)}</span></td>
      <td class="num">${m.donor_count}</td>
      <td class="num">${m.vote_count}</td>
      <td class="num">${m.trade_count > 0 ? m.trade_count : '<span class="muted">—</span>'}</td>
    </tr>`).join('');

  const tradeRows = trades.map(t => {
    // All trades in this feed are before-vote; show days_before_vote directly.
    const daysBefore = t.closest.days_before_vote;
    const proxLabel  = daysBefore === 0 ? 'same day' : `${daysBefore}d before`;
    const proxClass  = daysBefore === 0 ? 'tag same-day' : 'tag before';

    const closestLabel = t.closest.bill_title
      ? `<strong>${esc(t.closest.bill_title)}</strong>${t.closest.bill_id ? ` <span class="muted">${esc(t.closest.bill_id.replace(/-/g, ' ').toUpperCase())}</span>` : ''}`
      : esc((t.closest.vote_question ?? '').slice(0, 90));
    const closestHref = t.closest.bill_source_url ?? t.closest.vote_source_url ?? '#';

    const signals: string[] = [];
    if (t.closestJurisdiction) {
      const roleExtra = t.closestJurisdiction.member_committee_role && t.closestJurisdiction.member_committee_role !== 'member'
        ? ` · ${esc(t.closestJurisdiction.member_committee_role)}` : '';
      signals.push(`<span class="tag jurisdiction" title="${esc(t.closestJurisdiction.bill_committees ?? '')}">on committee${roleExtra}</span>`);
    }
    if ((t.closest as any).bill_mentions_ticker) {
      signals.push(`<span class="tag bill-match" title="Bill summary mentions ${esc(t.ticker ?? '')}">ticker in bill</span>`);
    }

    const jurisdictionVote = t.closestJurisdiction && t.closestJurisdiction !== t.closest
      ? `<div style="margin-top:3px;font-size:11px;" class="dim">Committee vote: <a class="row-link" href="${esc(safeUrl(t.closestJurisdiction.bill_source_url ?? t.closestJurisdiction.vote_source_url))}" target="_blank" rel="noopener">${t.closestJurisdiction.bill_title ? `<strong>${esc(t.closestJurisdiction.bill_title)}</strong>` : esc((t.closestJurisdiction.vote_question ?? '').slice(0, 60))}</a> <span class="tag before" style="font-size:10px;">${t.closestJurisdiction.days_before_vote}d</span></div>` : '';

    return `
    <tr data-member="${esc(t.member_name.toLowerCase())}" data-ticker="${esc((t.ticker ?? '').toLowerCase())}" data-asset="${esc((t.asset ?? '').toLowerCase())}" data-type="${esc(t.tx_type ?? '')}" data-jurisdiction="${t.closestJurisdiction ? '1' : '0'}">
      <td>${esc(t.tx_date ?? '')}</td>
      <td><a class="member" href="${memberHref(t.member_id, 'members/')}">${esc(t.member_name)}</a>${t.holder && t.holder !== 'self' ? ` <span class="tag holder-${esc(t.holder)}">${esc(t.holder)}</span>` : ''}</td>
      <td style="color:${(t.tx_type ?? '').includes('sale') ? '#e07840' : '#4caf7d'};">${esc(t.tx_type ?? '')}</td>
      <td>${t.ticker ? `<strong>${esc(t.ticker)}</strong> <span class="dim">—</span> ` : ''}${esc((t.asset ?? '').slice(0, 48))}</td>
      <td><span class="muted">${esc(t.amount_band ?? '')}</span></td>
      <td>
        <div><span class="${proxClass}">${esc(proxLabel)}</span> <span class="vote-count" title="votes in window">${t.vote_count}</span> ${signals.join(' ')}</div>
        <div style="margin-top:3px;"><a class="row-link" href="${esc(safeUrl(closestHref))}" target="_blank" rel="noopener">${closestLabel}</a></div>
        ${jurisdictionVote}
      </td>
      <td><a class="row-link" href="${esc(safeUrl(t.trade_source_url))}" target="_blank" rel="noopener">PTR</a></td>
    </tr>`;
  }).join('');

  const strongestRows = strongest.map(f => {
    const label = PATTERN_LABELS[f.pattern] ?? f.pattern;
    const conf = confidencePhrase({
      null_model: f.null_model,
      observed: f.observed,
      expected: f.expected,
      p_value: f.p_value,
      n_perm: f.n_perm,
      citingCount: f.citingCount,
    });
    return `
    <tr>
      <td><a class="member" href="${memberHref(f.member_id, 'members/')}">${esc(f.member_name)}</a></td>
      <td>${esc(label)}</td>
      <td>${esc(conf.lead)}</td>
    </tr>`;
  }).join('');

  const strongestBlock = strongest.length === 0
    ? ''
    : `<h2>Strongest flags</h2>
<p class="lede" style="margin-bottom:12px;">The patterns that most exceed what each member's own activity would produce by chance, across the corpus. Open a profile to see the evidence and method behind each.</p>
<table>
<thead><tr><th>Member</th><th>Pattern</th><th>Confidence</th></tr></thead>
<tbody>${strongestRows}</tbody>
</table>`;

  const body = `
<p class="lede" style="max-width:760px;">CivicLens reconstructs what members of Congress did — trades, votes, sponsorships, and donors — from primary sources, and flags where the timing or the money lines up in ways that stand out from chance. Every flag is reproducible and links back to the filing it came from. It reports patterns, not verdicts.</p>

<div class="how-to-read">
  <strong>How to read a flag</strong>
  <ul>
    <li>A flag is a measured pattern in the public record — not an accusation or a finding of wrongdoing.</li>
    <li>Confidence says how far the pattern exceeds what the member's own activity would produce by chance; the exact statistics are shown on each flag.</li>
    <li>Timing or sector alignment is not proof of intent or of non-public information. Read the cited records and judge for yourself.</li>
  </ul>
  <p style="margin:8px 0 0;"><a class="row-link" href="methodology.html">Full methodology — how each pattern is measured and scored →</a></p>
</div>

${strongestBlock}

<h2>Explore</h2>
<p class="lede"><a class="row-link" href="nexus.html">→ Trade ↔ bill nexus</a> — trades whose sector intersects a bill the member then voted on, ranked by proximity.</p>
<p class="lede"><a class="row-link" href="network.html">→ Co-sponsorship network</a> — who introduces bills together across the loaded corpus.</p>

<h2>Trades before votes — discretionary equities only</h2>
<p class="lede">Discretionary equity trades (stocks, options) made <em>before</em> a vote by the same member within 30 days. T-bills, ETFs, index funds, municipal bonds, and mutual funds excluded. One row per trade — sorted by committee jurisdiction overlap, then by days before vote. <span class="tag jurisdiction">on committee</span> means the member sat on a committee that handled that bill. <span class="tag bill-match">ticker in bill</span> means the bill summary mentions the traded ticker.</p>
${trades.length === 0
  ? '<div class="notice">No focused trade-vote pairs in DB yet. Run <code>npx tsx agents/pipeline.ts --load-pfd 2024</code> first.</div>'
  : `<div class="filter-bar" id="trades-filter">
  <input class="filter-input" id="trades-search" type="search" placeholder="Filter by member, ticker, or asset…" autocomplete="off">
  <label class="filter-toggle"><input type="checkbox" id="trades-type-buy"> purchases only</label>
  <label class="filter-toggle"><input type="checkbox" id="trades-type-sell"> sales only</label>
  <label class="filter-toggle"><input type="checkbox" id="trades-jurisdiction"> committee overlap only</label>
  <span class="filter-count" id="trades-count"></span>
</div>
<table id="trades-table">
<thead><tr><th>Trade date</th><th>Member</th><th>Type</th><th>Asset</th><th>Amount band</th><th>Before vote · signals</th><th>Source</th></tr></thead>
<tbody id="trades-tbody">${tradeRows}</tbody>
</table>`}

<h2>Corpus overview</h2>
<div class="filter-bar" id="corpus-filter">
  <input class="filter-input" id="corpus-search" type="search" placeholder="Filter by name, party, state, or chamber…" autocomplete="off">
  <span class="filter-count" id="corpus-count"></span>
</div>
<table id="corpus-table">
<thead><tr><th>Member</th><th>Party · Chamber · State</th><th class="num">Donors</th><th class="num">Votes</th><th class="num">Trades</th></tr></thead>
<tbody id="corpus-tbody">${overviewRows}</tbody>
</table>

<script>
(function() {
  function filterTable(tbodyId, countId, predicate) {
    const tbody = document.getElementById(tbodyId);
    if (!tbody) return;
    const rows = tbody.querySelectorAll('tr');
    let shown = 0;
    rows.forEach(function(row) {
      const vis = predicate(row);
      row.style.display = vis ? '' : 'none';
      if (vis) shown++;
    });
    const el = document.getElementById(countId);
    if (el) el.textContent = shown + ' / ' + rows.length;
  }

  // ── Corpus filter ──────────────────────────────────────────────────────────
  var corpusSearch = document.getElementById('corpus-search');
  function applyCorpusFilter() {
    var q = corpusSearch ? corpusSearch.value.trim().toLowerCase() : '';
    filterTable('corpus-tbody', 'corpus-count', function(row) {
      if (!q) return true;
      return (row.dataset.name   || '').includes(q) ||
             (row.dataset.party  || '').includes(q) ||
             (row.dataset.state  || '').includes(q) ||
             (row.dataset.chamber|| '').includes(q);
    });
  }
  if (corpusSearch) {
    corpusSearch.addEventListener('input', applyCorpusFilter);
    applyCorpusFilter();
  }

  // ── Trades filter ──────────────────────────────────────────────────────────
  var tradesSearch       = document.getElementById('trades-search');
  var tradesBuy          = document.getElementById('trades-type-buy');
  var tradesSell         = document.getElementById('trades-type-sell');
  var tradesJurisdiction = document.getElementById('trades-jurisdiction');
  function applyTradesFilter() {
    var q    = tradesSearch       ? tradesSearch.value.trim().toLowerCase() : '';
    var buy  = tradesBuy          ? tradesBuy.checked  : false;
    var sell = tradesSell         ? tradesSell.checked : false;
    var jur  = tradesJurisdiction ? tradesJurisdiction.checked : false;
    filterTable('trades-tbody', 'trades-count', function(row) {
      if (q && !(
        (row.dataset.member || '').includes(q) ||
        (row.dataset.ticker || '').includes(q) ||
        (row.dataset.asset  || '').includes(q)
      )) return false;
      var type = (row.dataset.type || '').toLowerCase();
      if (buy  && !type.includes('purchase')) return false;
      if (sell && !type.includes('sale'))     return false;
      if (jur  && row.dataset.jurisdiction !== '1') return false;
      return true;
    });
  }
  [tradesSearch, tradesBuy, tradesSell, tradesJurisdiction].forEach(function(el) {
    if (el) el.addEventListener(el.tagName === 'INPUT' && el.type === 'checkbox' ? 'change' : 'input', applyTradesFilter);
  });
  applyTradesFilter();
})();
</script>
`;

  const html = layout('CivicLens — Corpus', `<a href="index.html">Corpus</a>`, body);
  writeFileSync(resolve(OUT_DIR, 'index.html'), html);
  console.log(`  ✓ site/index.html  (${overview.length} members, ${trades.length} trade rows)`);
}

// ─── Member page ────────────────────────────────────────────────────────────

interface MemberDetail {
  member_id: string;
  name: string;
  party: string | null;
  chamber: string | null;
  state: string | null;
  district: string | null;
  bio_summary: string | null;
  bioguide_id: string | null;
  fec_candidate_id: string | null;
  trade_activity: string | null;
}

export async function fetchMember(memberId: string): Promise<MemberDetail | null> {
  const conn = await getDb();
  const r = await conn.run(
    `SELECT member_id, name, party, chamber, state, district, bio_summary, bioguide_id,
            fec_candidate_id, trade_activity
     FROM members WHERE member_id = ?`,
    [memberId],
  );
  const rows = await r.getRowObjects() as any[];
  if (rows.length === 0) return null;
  const m = rows[0];
  return {
    member_id: String(m.member_id),
    name: String(m.name),
    party: m.party ?? null,
    chamber: m.chamber ?? null,
    state: m.state ?? null,
    district: m.district ?? null,
    bio_summary: m.bio_summary ?? null,
    bioguide_id: m.bioguide_id ?? null,
    fec_candidate_id: m.fec_candidate_id ?? null,
    trade_activity:   m.trade_activity ?? null,
  };
}

async function fetchTopDonors(memberId: string, limit = 15): Promise<any[]> {
  const conn = await getDb();
  const r = await conn.run(
    `SELECT donor_name, donor_type, amount, latest_date, source_url
     FROM donors WHERE member_id = ?
     ORDER BY amount DESC, donor_name ASC, donor_type ASC, latest_date DESC, source_url ASC
     LIMIT ?`,
    [memberId, limit],
  );
  return await r.getRowObjects() as any[];
}

const RECENT_TRADES_LIMIT = 500;

async function fetchAllTrades(memberId: string, limit = RECENT_TRADES_LIMIT): Promise<any[]> {
  const conn = await getDb();
  const r = await conn.run(
    `SELECT filing_id, tx_date, tx_type, asset, ticker, asset_type, amount_band, holder,
            sub_account, source_url
     FROM pfd_transactions WHERE member_id = ?
     ORDER BY tx_date DESC, filing_id ASC, ticker ASC, asset ASC, tx_type ASC,
              amount_band ASC, holder ASC, sub_account ASC, source_url ASC
     LIMIT ?`,
    [memberId, limit],
  );
  return await r.getRowObjects() as any[];
}

interface TimelineVote {
  date: string;
  position: string;
  question: string;
  bill_title: string | null;
  source_url: string | null;
}

interface TimelineTrade {
  date: string;
  tx_type: string;
  asset: string;
  ticker: string | null;
  amount_band: string;
  source_url: string | null;
}

async function fetchTimelineData(memberId: string): Promise<{ votes: TimelineVote[]; trades: TimelineTrade[] }> {
  const conn = await getDb();

  // Votes: cap at 2000, sorted ascending for the timeline axis
  const vr = await conn.run(
    `SELECT v.date, v.position, v.question, bs.title AS bill_title, v.source_url
     FROM votes v
     LEFT JOIN bill_summaries bs ON bs.bill_id = v.bill_id
     WHERE v.member_id = ? AND v.date IS NOT NULL
     ORDER BY v.date ASC, v.question ASC, v.position ASC, bs.title ASC, v.source_url ASC
     LIMIT 2000`,
    [memberId],
  );
  const vrows = await vr.getRowObjects() as any[];
  const votes: TimelineVote[] = vrows.map(r => ({
    date:       String(r.date),
    position:   String(r.position ?? ''),
    question:   String(r.question ?? ''),
    bill_title: r.bill_title ? String(r.bill_title) : null,
    source_url: r.source_url ? String(r.source_url) : null,
  }));

  // Trades: all of them, ascending
  const tr = await conn.run(
    `SELECT tx_date AS date, tx_type, asset, ticker, amount_band, source_url
     FROM pfd_transactions
     WHERE member_id = ? AND tx_date IS NOT NULL
     ORDER BY tx_date ASC, ticker ASC, asset ASC, tx_type ASC, amount_band ASC, source_url ASC`,
    [memberId],
  );
  const trows = await tr.getRowObjects() as any[];
  const trades: TimelineTrade[] = trows.map(r => ({
    date:        String(r.date),
    tx_type:     String(r.tx_type ?? ''),
    asset:       String(r.asset ?? ''),
    ticker:      r.ticker ? String(r.ticker) : null,
    amount_band: String(r.amount_band ?? ''),
    source_url:  r.source_url ? String(r.source_url) : null,
  }));

  return { votes, trades };
}

export function buildTimelineBlock(_memberId: string, votes: TimelineVote[], trades: TimelineTrade[]): string {
  if (votes.length === 0 && trades.length === 0) {
    return '<p class="muted">No dated records to display on timeline.</p>';
  }

  // safeJson prevents </script> breakout; client-side escHtml() still guards DOM writes.
  const dataJson = safeJson({ votes, trades });

  return `<div id="tl-wrap" style="position:relative;width:100%;overflow-x:auto;border:1px solid var(--line);border-radius:4px;margin-bottom:8px;background:#080a0d;">
  <svg id="tl-svg" style="display:block;min-width:900px;"></svg>
  <div id="tl-tip" style="position:fixed;display:none;background:#1e2229;border:1px solid var(--line);border-radius:4px;padding:8px 12px;font-size:12px;color:var(--fg);pointer-events:none;max-width:320px;z-index:999;line-height:1.5;"></div>
</div>
<div style="font-size:11px;color:var(--fg-muted);margin-bottom:16px;">
  <span style="margin-right:14px;">● <span style="color:#5b9ed8;">Yea</span></span>
  <span style="margin-right:14px;">● <span style="color:#d65a5a;">Nay</span></span>
  <span style="margin-right:14px;">● <span style="color:#5f6368;">Present / Not voting</span></span>
  <span style="margin-right:14px;">◆ <span style="color:#4caf7d;">Purchase</span></span>
  <span style="margin-right:14px;">◆ <span style="color:#e07840;">Sale</span></span>
</div>
<script>
(function() {
  const DATA = ${dataJson};
  const svgEl = document.getElementById('tl-svg');
  const tip   = document.getElementById('tl-tip');
  if (!svgEl || !DATA.votes.length && !DATA.trades.length) return;

  function escHtml(s) {
    return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }
  // Mirrors the server-side safeUrl() allowlist: source_url is external
  // primary-source data, so only http(s) may reach an href. (\\/ because this
  // emits through a template literal — a bare \\ would be eaten server-side.)
  function safeHref(u) {
    return /^https?:\\/\\//i.test(String(u ?? '')) ? u : '#';
  }

  const PAD = { top: 28, bottom: 28, left: 48, right: 24 };
  const ROW_VOTE = 28, ROW_TRADE = 62, H = 96;

  const allDates = DATA.votes.map(v => v.date).concat(DATA.trades.map(t => t.date));
  const minD = allDates.reduce((a, b) => a < b ? a : b);
  const maxD = allDates.reduce((a, b) => a > b ? a : b);

  const wrap = document.getElementById('tl-wrap');
  const totalWidth = Math.max(wrap.clientWidth, 900);
  const innerW = totalWidth - PAD.left - PAD.right;

  svgEl.setAttribute('width', totalWidth);
  svgEl.setAttribute('height', H);

  const NS = 'http://www.w3.org/2000/svg';
  function el(tag, attrs, parent) {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    if (parent) parent.appendChild(e);
    return e;
  }

  function dateToX(d) {
    const t0 = new Date(minD).getTime(), t1 = new Date(maxD).getTime();
    const t  = new Date(d).getTime();
    return PAD.left + (t1 === t0 ? innerW / 2 : (t - t0) / (t1 - t0) * innerW);
  }

  const svg = el('svg', { width: totalWidth, height: H }, null);
  svgEl.parentNode.replaceChild(svg, svgEl);
  svg.id = 'tl-svg';
  svg.style.display = 'block';
  svg.style.minWidth = '900px';

  // Axis line
  el('line', { x1: PAD.left, y1: H - PAD.bottom, x2: totalWidth - PAD.right, y2: H - PAD.bottom, stroke: '#2a2e35', 'stroke-width': '1' }, svg);

  // Year ticks
  const y0 = parseInt(minD.slice(0,4)), y1 = parseInt(maxD.slice(0,4));
  for (let y = y0; y <= y1 + 1; y++) {
    const d = y + '-01-01';
    if (d < minD || d > maxD + '-99') continue;
    const x = dateToX(d);
    el('line', { x1: x, y1: H - PAD.bottom, x2: x, y2: H - PAD.bottom + 5, stroke: '#2a2e35' }, svg);
    const t = el('text', { x: x, y: H - PAD.bottom + 14, 'text-anchor': 'middle', fill: '#5f6368', 'font-size': '10' }, svg);
    t.textContent = String(y);
  }

  // Vote position color
  function voteColor(pos) {
    const p = (pos ?? '').toLowerCase();
    if (p === 'yea') return '#5b9ed8';
    if (p === 'nay') return '#d65a5a';
    return '#3a3e45';
  }

  // Trade color
  function tradeColor(type) {
    const t = (type ?? '').toLowerCase();
    if (t === 'purchase') return '#4caf7d';
    if (t.startsWith('sale')) return '#e07840';
    return '#9aa0a6';
  }

  // Tooltip helpers
  function showTip(evt, html) {
    tip.style.display = 'block';
    tip.innerHTML = html;
    moveTip(evt);
  }
  function moveTip(evt) {
    const x = evt.clientX + 14, y = evt.clientY - 8;
    tip.style.left = Math.min(x, window.innerWidth - 340) + 'px';
    tip.style.top  = Math.max(y, 4) + 'px';
  }
  function hideTip() { tip.style.display = 'none'; }

  // Votes — cluster by month so 2000 dots don't pile up.
  // Pick one representative per month (the Nay if any, else first).
  const byMonth = new Map();
  for (const v of DATA.votes) {
    const mo = v.date.slice(0, 7);
    if (!byMonth.has(mo)) byMonth.set(mo, []);
    byMonth.get(mo).push(v);
  }
  for (const [mo, vs] of byMonth) {
    // Pick the most "interesting": Nay > Present > Yea (surface dissent)
    const priority = v => v.position === 'Nay' ? 0 : v.position === 'Present' ? 1 : v.position === 'Not Voting' ? 2 : 3;
    vs.sort((a, b) => priority(a) - priority(b));
    const rep = vs[0];
    const x = dateToX(rep.date);
    const c = el('circle', { cx: x, cy: ROW_VOTE, r: '3', fill: voteColor(rep.position), opacity: '0.75', style: 'cursor:default' }, svg);
    const allInMonth = vs.length;
    c.addEventListener('mouseenter', evt => {
      const label = escHtml(rep.bill_title ?? rep.question).slice(0, 120);
      const href  = rep.source_url ? '<br><a href="' + escHtml(safeHref(rep.source_url)) + '" target="_blank" rel="noopener" style="color:#79b8ff;">source ↗</a>' : '';
      showTip(evt,
        '<strong>' + escHtml(rep.date) + '</strong> · ' + escHtml(rep.position) +
        (allInMonth > 1 ? ' <span style="color:#5f6368;">(+' + (allInMonth-1) + ' more that month)</span>' : '') +
        '<br>' + label + href
      );
    });
    c.addEventListener('mousemove', moveTip);
    c.addEventListener('mouseleave', hideTip);
  }

  // Trades — diamond shape (rotated square)
  for (const t of DATA.trades) {
    const x = dateToX(t.date);
    const size = 5;
    const pts = [x+','+( ROW_TRADE-size), (x+size)+','+ROW_TRADE, x+','+(ROW_TRADE+size), (x-size)+','+ROW_TRADE].join(' ');
    const d = el('polygon', { points: pts, fill: tradeColor(t.tx_type), opacity: '0.9', style: 'cursor:default' }, svg);
    d.addEventListener('mouseenter', evt => {
      const asset = escHtml((t.ticker ? t.ticker + ' — ' : '') + t.asset).slice(0, 100);
      const href  = t.source_url ? '<br><a href="' + escHtml(safeHref(t.source_url)) + '" target="_blank" rel="noopener" style="color:#79b8ff;">PTR ↗</a>' : '';
      showTip(evt,
        '<strong>' + escHtml(t.date) + '</strong> · ' + escHtml(t.tx_type) +
        '<br>' + asset +
        '<br><span style="color:#5f6368;">' + escHtml(t.amount_band) + '</span>' + href
      );
    });
    d.addEventListener('mousemove', moveTip);
    d.addEventListener('mouseleave', hideTip);
  }

  // Row labels
  if (DATA.votes.length) {
    const lt = el('text', { x: PAD.left - 4, y: ROW_VOTE + 4, 'text-anchor': 'end', fill: '#5f6368', 'font-size': '10' }, svg);
    lt.textContent = 'votes';
  }
  if (DATA.trades.length) {
    const lt = el('text', { x: PAD.left - 4, y: ROW_TRADE + 4, 'text-anchor': 'end', fill: '#5f6368', 'font-size': '10' }, svg);
    lt.textContent = 'trades';
  }
})();
<\/script>`;
}

// Current Congress + cycle. 119th Congress = 2025-2026 (Jan 3 2025 – Jan 3 2027).
const CURRENT_CONGRESS = 119;
const CYCLE_START = '2025-01-03';
const CYCLE_END   = '2027-01-03';

// Render-layer dedup for known aliases (e.g. name variants that share a bioguide).
// Ensures exactly one page per logical member even if members table temporarily has stale rows.
const MEMBER_ID_ALIASES: Record<string, string> = { 'bernard-sanders': 'bernie-sanders' };
function canonId(id: string): string { return MEMBER_ID_ALIASES[id] ?? id; }

interface ActivityGlance {
  trades: number;
  tradeVolume: number;       // sum of band midpoints, nullable bands skipped
  votes: number;
  billsSponsored: number;
  topDonorType: string | null;
  distinctTickers: number;   // distinct tickers in pfd_transactions for this cycle
  tradesNearRelatedVote: number; // distinct trades within 14d of a related vote (ticker mention OR committee jurisdiction)
}

async function fetchActivityGlance(memberId: string): Promise<ActivityGlance> {
  const conn = await getDb();

  // Single rolled-up query for the four counts that come from per-member tables.
  const r = await conn.run(`
    WITH band_mid AS (
      SELECT CASE amount_band
        WHEN '$1,001 - $15,000'        THEN 8000
        WHEN '$15,001 - $50,000'       THEN 32500
        WHEN '$50,001 - $100,000'      THEN 75000
        WHEN '$100,001 - $250,000'     THEN 175000
        WHEN '$250,001 - $500,000'     THEN 375000
        WHEN '$500,001 - $1,000,000'   THEN 750000
        WHEN '$1,000,001 - $5,000,000' THEN 3000000
        WHEN '$5,000,001 - $25,000,000' THEN 15000000
        WHEN '$25,000,001 - $50,000,000' THEN 37500000
        WHEN 'Over $50,000,000'        THEN 50000000
        ELSE NULL
      END AS mid
      FROM pfd_transactions
      WHERE member_id = ? AND tx_date >= ?::DATE AND tx_date < ?::DATE
    ),
    counts AS (
      SELECT
        (SELECT count(*) FROM pfd_transactions WHERE member_id = ? AND tx_date >= ?::DATE AND tx_date < ?::DATE) AS trades,
        (SELECT coalesce(sum(mid), 0) FROM band_mid)                                                           AS trade_volume,
        (SELECT count(*) FROM votes  WHERE member_id = ? AND date >= ?::DATE AND date < ?::DATE)               AS votes,
        (SELECT count(*) FROM bills  WHERE member_id = ? AND sponsor_role = 'sponsor')                         AS bills_sponsored
    )
    SELECT * FROM counts
  `, [
    memberId, CYCLE_START, CYCLE_END,
    memberId, CYCLE_START, CYCLE_END,
    memberId, CYCLE_START, CYCLE_END,
    memberId,
  ]);
  const row = (await r.getRowObjects())[0] as any;

  // Top donor type — separate query (different aggregation shape).
  const dtR = await conn.run(`
    SELECT donor_type, sum(amount) AS total
    FROM donors
    WHERE member_id = ? AND donor_type IS NOT NULL
    GROUP BY donor_type
    ORDER BY total DESC, donor_type ASC
    LIMIT 1
  `, [memberId]);
  const dtRow = (await dtR.getRowObjects())[0] as any;

  // Distinct tickers traded in cycle.
  const dtcR = await conn.run(`
    SELECT count(DISTINCT ticker) AS n
    FROM pfd_transactions
    WHERE member_id = ? AND ticker IS NOT NULL AND ticker <> ''
      AND tx_date >= ?::DATE AND tx_date < ?::DATE
  `, [memberId, CYCLE_START, CYCLE_END]);
  const dtcRow = (await dtcR.getRowObjects())[0] as any;

  // Spec metric: distinct trades within 14 days of a related vote, where
  // "related" means the bill summary names the traded ticker OR the trader
  // sits on a committee with jurisdiction over the bill. Counts unique
  // (filing, asset/ticker) trades, not pair rows.
  const relR = await conn.run(`
    SELECT count(DISTINCT (trade_filing_id || '|' || COALESCE(asset,'') || '|' || COALESCE(ticker,''))) AS n
    FROM v_suspicious_trades
    WHERE member_id = ?
      AND tx_date >= ?::DATE AND tx_date < ?::DATE
      AND days_abs <= 14
      AND (bill_mentions_ticker = TRUE OR member_on_bill_committee = TRUE)
  `, [memberId, CYCLE_START, CYCLE_END]);
  const relRow = (await relR.getRowObjects())[0] as any;

  return {
    trades:           Number(row.trades ?? 0),
    tradeVolume:      Number(row.trade_volume ?? 0),
    votes:            Number(row.votes ?? 0),
    billsSponsored:   Number(row.bills_sponsored ?? 0),
    topDonorType:     dtRow ? String(dtRow.donor_type) : null,
    distinctTickers:  Number(dtcRow.n ?? 0),
    tradesNearRelatedVote: Number(relRow?.n ?? 0),
  };
}

function renderActivityGlance(g: ActivityGlance): string {
  const cell = (label: string, value: string) =>
    `<div class="glance-cell"><div class="glance-value">${value}</div><div class="glance-label">${esc(label)}</div></div>`;
  return `
<p class="lede" style="margin-bottom:8px;">${CURRENT_CONGRESS}th Congress, ${CYCLE_START.slice(0,4)}–${CYCLE_END.slice(0,4)} cycle. Counts use available records for this cycle unless labeled otherwise. Roll calls include recorded absences. Trade volume uses estimates from disclosed ranges. Donor type uses all loaded cycles.</p>
<div class="glance-grid">
  ${cell('Trades',                   g.trades.toLocaleString())}
  ${cell('Estimated trade volume',             fmtMoney(g.tradeVolume))}
  ${cell('Roll calls in this cycle',   g.votes.toLocaleString())}
  ${cell('Bills sponsored (all-time)', g.billsSponsored.toLocaleString())}
  ${cell('Top donor type',           g.topDonorType ?? '—')}
  ${cell('Distinct tickers traded',  g.distinctTickers.toLocaleString())}
  ${cell('Trades within 14d of related vote', g.tradesNearRelatedVote.toLocaleString())}
</div>
`;
}

interface CosponsorEdgeForMember {
  peer_id: string;
  peer_name: string;
  peer_party: string | null;
  shared_bills: number;
}

async function fetchCosponsorEdgesForMember(memberId: string, limit = 5): Promise<CosponsorEdgeForMember[]> {
  const conn = await getDb();
  const r = await conn.run(`
    WITH pairs AS (
      SELECT b.member_id AS peer_id, count(*) AS shared_bills
      FROM bills a
      JOIN bills b ON a.bill_id = b.bill_id AND a.member_id <> b.member_id
      WHERE a.member_id = ?
      GROUP BY b.member_id
    )
    SELECT p.peer_id, m.name AS peer_name, m.party AS peer_party, p.shared_bills
    FROM pairs p
    JOIN members m ON m.member_id = p.peer_id
    ORDER BY p.shared_bills DESC, m.name ASC, p.peer_id ASC
    LIMIT ?
  `, [memberId, limit]);
  const rows = await r.getRowObjects() as any[];
  return rows.map(row => ({
    peer_id:      String(row.peer_id),
    peer_name:    String(row.peer_name),
    peer_party:   row.peer_party ?? null,
    shared_bills: Number(row.shared_bills),
  }));
}

// Only the approved roster is packaged. Other peers are still evidence.
export function peerLabel(id: string, name: string, published?: ReadonlySet<string>): string {
  if (published && !published.has(id)) return esc(name);
  return `<a class="member" href="${memberHref(id)}">${esc(name)}</a>`;
}

function renderCosponsorEmbed(edges: CosponsorEdgeForMember[], published?: ReadonlySet<string>): string {
  if (edges.length === 0) {
    return `
<p class="muted">No shared-bill peers in corpus.</p>
`;
  }
  const rows = edges.map(e => `
    <tr>
      <td>${peerLabel(e.peer_id, e.peer_name, published)} ${e.peer_party ? `<span class="tag ${partyClass(e.peer_party)}" style="margin-left:4px;">${esc(e.peer_party)}</span>` : ''}</td>
      <td class="num">${e.shared_bills}</td>
    </tr>`).join('');
  return `
<p class="lede" style="margin-bottom:8px;">Top peers by shared bills in the loaded corpus.${published ? '' : ' <a class="row-link" href="../network.html">→ Full co-sponsorship network</a>'}</p>
<div class="table-scroll" role="region" aria-label="Co-sponsorship peers" tabindex="0">
<table>
  <thead><tr><th>Peer</th><th class="num">Shared bills</th></tr></thead>
  <tbody>${rows}</tbody>
</table>
</div>
`;
}

// Mechanical, non-pejorative display labels (spec: pattern names describe what
// the pattern IS, never what it implies).
const PATTERN_LABELS: Record<string, string> = {
  'trade-vote-alignment': 'Trade ↔ vote alignment',
  'spousal-trade-timing': 'Spousal trade timing',
  'donor-sector-vote-alignment': 'Donor sector ↔ sponsorship',
};

// Maps a cited-row kind to the in-page section anchor that renders it, so flag
// evidence chips deep-link to the underlying rows. Only kinds with a dedicated
// rendered section appear here; others (bill/contract/ie) render as plain text.
const EVIDENCE_ANCHOR: Record<string, string> = {
  trade: '#sec-trades',
  vote: '#sec-timeline',
  donor: '#sec-donors',
};

// Pattern intensity (0..1) → existing weight-only visual tier from the visual
// identity pass. No color affect; weight scales with substrate, not "badness".
// Scored-null cap (docs/2026-07-20-timing-detectors-scoring.md): a flag scored
// against the per-member null that is NOT significant (p >= 0.05) is capped at
// the lowest weight tier — the DB `intensity` column stays untouched, the cap is
// render-only. Unscored rows (p_value NULL/undefined) keep prior behavior.
export function patternIntensityClass(i: number, pValue?: number | null): string {
  if (pValue != null && pValue >= 0.05) return 'intensity-low';
  if (i >= 0.8) return 'intensity-high';
  if (i >= 0.6) return 'intensity-medium';
  return 'intensity-low';
}

// Static, render-only display copy per detector. This is UI text, not data —
// no schema or pipeline dependency. "How measured" + "what this doesn't show".
// Voice: factual, evidence-driven, non-accusatory.
const PATTERN_META: Record<string, { mechanism: string; caveat: string }> = {
  'trade-vote-alignment': {
    mechanism:
      'Counts discretionary stock trades placed within 14 days before a vote on a bill the ' +
      "member's committee handled or whose text names the traded company.",
    caveat:
      'Timing proximity is not proof of intent or of non-public information. Committee ' +
      'jurisdiction is a proxy for influence, not evidence of a hearing on that company.',
  },
  'spousal-trade-timing': {
    mechanism:
      'Flags trades held by a spouse or jointly, placed within 14 days before a vote on a ' +
      "bill the member's committee handled.",
    caveat:
      'Spouse or joint accounts may be independently managed. CivicLens has no hearing ' +
      'calendar; committee jurisdiction is the relevance proxy.',
  },
  'donor-sector-vote-alignment': {
    mechanism:
      'Flags economic sectors where the member both draws top campaign money and personally ' +
      'sponsors focused legislation, using a hand-curated, version-controlled industry-to-theme crosswalk.',
    caveat:
      'Drawing donations from, and legislating on, the same sector is expected for members who ' +
      'represent that industry. This is alignment, not a quid pro quo.',
  },
};

// Plain-English confidence + exact stat backing. Derived ONLY from pattern_hits
// columns the caller already has (null_model/observed/expected/p_value/n_perm)
// plus the count of cited rows. Never fabricates statistics: unscored detectors
// (null_model IS NULL) get an honest descriptive lead and no stat line.
function confidencePhrase(r: {
  null_model: string | null;
  observed: number | null;
  expected: number | null;
  p_value: number | null;
  n_perm: number | null;
  citingCount: number;
}): { lead: string; stats: string | null } {
  if (r.null_model == null || r.p_value == null) {
    return {
      lead: `Based on ${r.citingCount} cited record${r.citingCount === 1 ? '' : 's'}; not statistically scored against a null model.`,
      stats: null,
    };
  }
  const p = Number(r.p_value);
  const observed = Number(r.observed);
  const expected = Number(r.expected);
  const nPerm = Number(r.n_perm);
  const stats =
    `observed ${observed} vs expected ${expected.toFixed(2)} under a ${r.null_model} null` +
    ` · ${nPerm.toLocaleString()} permutations · p = ${p.toFixed(3)}`;
  if (p <= 0.05) {
    const fold = expected > 0 ? observed / expected : null;
    const foldTxt = fold && Number.isFinite(fold)
      ? `about ${fold.toFixed(1)}× more than this member's own trading would produce by chance`
      : "more than this member's own trading would produce by chance";
    return { lead: `Stands out: ${foldTxt}.`, stats };
  }
  return {
    lead: "About what this member's own trading would produce by chance — not flagged as unusual.",
    stats,
  };
}

// Money & votes substrate: the same two queries the donor-sector detector
// reads (imported from it), aggregated per theme. Ordering is total-ordered
// in JS (dollars DESC, then theme ASC) to keep the build deterministic.
async function fetchMoneyVotes(memberSlug: string): Promise<MoneyVotesData> {
  const conn = await getDb();

  const dRes = await conn.run(DONOR_SQL, [memberSlug]);
  const donorThemes = (await dRes.getRowObjects()) as unknown as Array<{
    theme: string; theme_total: number; min_cycle: number; max_cycle: number;
  }>;
  const mappedTotal = donorThemes.reduce((a, t) => a + Number(t.theme_total), 0);
  if (donorThemes.length === 0 || mappedTotal <= 0) {
    return { mappedTotal: 0, themes: [] };
  }

  const sRes = await conn.run(SPONSORED_SQL, [memberSlug]);
  const sponsored = (await sRes.getRowObjects()) as unknown as Array<{ bill_id: string; theme: string }>;
  const billsByTheme = new Map<string, Set<string>>();
  for (const b of sponsored) {
    if (!billsByTheme.has(b.theme)) billsByTheme.set(b.theme, new Set());
    billsByTheme.get(b.theme)!.add(b.bill_id);
  }

  const themes: MoneyVotesTheme[] = donorThemes
    .map(t => ({
      theme: t.theme,
      total: Number(t.theme_total),
      share: Number(t.theme_total) / mappedTotal,
      focusedBills: billsByTheme.get(t.theme)?.size ?? 0,
      cycles: Number(t.min_cycle) === Number(t.max_cycle)
        ? String(t.min_cycle)
        : `${t.min_cycle}–${t.max_cycle}`,
    }))
    .sort((a, b) => b.total - a.total || a.theme.localeCompare(b.theme));

  return { mappedTotal, themes };
}

async function renderPatterns(memberSlug: string): Promise<string> {
  const conn = await getDb();
  const res = await conn.run(
    `SELECT pattern, finding, intensity, citing_json, dates_json,
            null_model, observed, expected, p_value, z_score, n_perm
       FROM pattern_hits WHERE member = ?
      ORDER BY z_score DESC NULLS LAST, intensity DESC, detected_at DESC, pattern ASC`,
    [memberSlug],
  );
  const rows = (await res.getRowObjects()) as any[];

  if (rows.length === 0) {
    return `
<p class="muted">No patterns detected at current thresholds.</p>`;
  }

  const cards = rows
    .map(r => {
      const label = PATTERN_LABELS[String(r.pattern)] ?? String(r.pattern);
      const intensity = Number(r.intensity);
      const citing = JSON.parse(String(r.citing_json)) as {
        kind: string;
        id: string;
        label: string;
      }[];
      const dates = JSON.parse(String(r.dates_json)) as string[];
      const span =
        dates.length > 1
          ? `${dates[0]} – ${dates[dates.length - 1]}`
          : dates[0] ?? '';

      const meta = PATTERN_META[String(r.pattern)];
      const conf = confidencePhrase({
        null_model: r.null_model ?? null,
        observed: r.observed ?? null,
        expected: r.expected ?? null,
        p_value: r.p_value ?? null,
        n_perm: r.n_perm ?? null,
        citingCount: citing.length,
      });

      // Evidence: labeled chips grouped by kind. Each chip links to the on-page
      // section that renders that evidence, so the reader can jump from the flag
      // to the underlying rows. Kinds without a dedicated section (bill/contract/
      // ie — no standalone list is rendered) stay plain text rather than point at
      // a non-existent anchor.
      const byKind = new Map<string, string[]>();
      for (const c of citing) {
        if (!byKind.has(c.kind)) byKind.set(c.kind, []);
        byKind.get(c.kind)!.push(c.label);
      }
      const evidence = [...byKind.entries()]
        .map(([kind, labels]) => {
          const anchor = EVIDENCE_ANCHOR[kind];
          // anchor is from the EVIDENCE_ANCHOR constant map, not external data — no safeUrl needed.
          const chip = (l: string) =>
            anchor
              ? `<a class="ev-chip" href="${anchor}">${esc(l)}</a>`
              : `<span class="ev-chip">${esc(l)}</span>`;
          const shown = labels.slice(0, 8).map(chip).join(' ');
          const more =
            labels.length > 8 ? ` <span class="muted">+${labels.length - 8} more</span>` : '';
          return `<div style="margin-top:4px;"><span class="ev-kind">${esc(kind)}</span>${shown}${more}</div>`;
        })
        .join('');

      const mechHtml = meta ? `<div class="fc-mech">How measured: ${esc(meta.mechanism)}</div>` : '';
      const statsHtml = conf.stats ? `<div class="fc-stats">${esc(conf.stats)}</div>` : '';
      const caveatHtml = meta ? `<div class="fc-caveat">What this doesn't show: ${esc(meta.caveat)}</div>` : '';

      return `<div class="trade-card flag-card ${patternIntensityClass(intensity, r.p_value ?? null)}">
        <div class="tc-header">
          <div class="tc-asset">${esc(label)}</div>
          <div class="tc-meta">${esc(span)}</div>
        </div>
        <div class="fc-why">${esc(String(r.finding))}</div>
        ${mechHtml}
        <div class="fc-conf"><strong>${esc(conf.lead)}</strong></div>
        ${statsHtml}
        <div class="fc-evidence">${evidence}</div>
        ${caveatHtml}
      </div>`;
    })
    .join('\n');

  return `
<p class="lede" style="margin-bottom:12px;">Each flag describes its rule and lists the records it cites. Visual weight can reflect the number and type of matches. <a class="row-link" href="../methodology.html">How patterns are measured →</a></p>
${cards}`;
}

// FEC election cycles to render for a member: EVERY cycle they have IE on
// record for, newest first — else the current election cycle (so the empty
// shell is labeled with the cycle that was actually checked). Derived, never
// hardcoded — some members have 2026 IE loaded while others stop at 2024.
const CURRENT_FEC_CYCLE = Number(CYCLE_END.slice(0, 4)) - 1;

/**
 * All cycles with IE rows, newest first. ORDER BY cycle DESC is already a total
 * order (one row per cycle after GROUP BY), which the render path requires for
 * byte-reproducibility.
 */
async function ieCyclesFor(memberId: string): Promise<number[]> {
  const conn = await getDb();
  const rows = (await (await conn.run(
    `SELECT cycle::int AS cycle FROM super_pac_ie WHERE member_id = ?
      GROUP BY cycle ORDER BY cycle DESC`,
    [memberId],
  )).getRowObjects()) as Array<{ cycle: number }>;
  return orderIeCycles(rows);
}

async function renderOutsideSpending(m: MemberDetail, cycles: number[]): Promise<string> {
  if (!m.fec_candidate_id) return outsideSpendingEmptyShell('no-fec-id');

  // One report per cycle, in the caller's (newest-first) order. A cycle whose
  // fetch fails is dropped rather than failing the whole section — a member
  // with a good 2024 and a broken 2026 still gets their 2024 spending rendered.
  // A dropped cycle is disclosed on the page (see ieFetchOutcome): the DB said
  // that cycle has rows, so omitting it silently would hide real money.
  //
  // `fetched` tracks cycles the API actually answered for, including a truthful
  // zero — a cycle that fetched fine and had no spending is NOT a failure and
  // must never be reported as unavailable.
  const reports: Array<{ cycle: number; report: SuperPacIEReport }> = [];
  const fetched: number[] = [];
  for (const cycle of cycles) {
    try {
      const report = await fetchSuperPacIE(m.fec_candidate_id, cycle, { topFunders: 3 });
      fetched.push(cycle);
      if (report.supporting.length > 0 || report.opposing.length > 0) reports.push({ cycle, report });
    } catch (e) {
      console.warn(`[outside-spending] fetch failed for ${m.member_id} ${cycle}:`, (e as Error).message);
    }
  }

  const outcome = ieFetchOutcome(cycles, fetched);
  const unavailableBlock = outcome.kind === 'complete'
    ? ''
    : `<p class="muted" style="margin-bottom:8px;">${esc(ieUnavailableNote(outcome.failed))}</p>`;

  // Every cycle failed: the empty shell would claim "no independent-expenditure
  // spending found", which the DB contradicts. Say what actually happened.
  if (outcome.kind === 'total') {
    return sectionShell('sec-outside-spending', 'Outside spending (Super PACs)', unavailableBlock);
  }

  if (reports.length === 0) {
    return outcome.kind === 'partial'
      ? sectionShell('sec-outside-spending', 'Outside spending (Super PACs)', unavailableBlock)
      : outsideSpendingEmptyShell('no-ie');
  }

  function fmtPac(p: SuperPacIE, funders: SuperPacFunder[] | undefined): string {
    const meta = [p.committeeType, p.designation, p.party].filter(Boolean).join(' · ');
    const realFunders = (funders ?? []).filter(f => !f.isPassthrough);
    const fundersHtml = realFunders.length > 0
      ? `<div class="dim" style="font-size:11px; margin-top:4px;">
           Top funders: ${realFunders.slice(0, 3).map(f =>
             `${esc(f.contributorName)} <span class="muted">${fmtMoney(f.amount)}</span>`
           ).join(' · ')}
         </div>`
      : '';
    return `<div class="pac-row">
      <div class="pac-name"><strong>${esc(p.committeeName ?? p.committeeId)}</strong>
        ${meta ? `<span class="muted" style="font-size:11px;"> · ${esc(meta)}</span>` : ''}
      </div>
      <div class="pac-amount num">${fmtMoney(p.totalAmount)} <span class="muted" style="font-size:11px;">(${p.count} filing${p.count === 1 ? '' : 's'})</span></div>
      ${fundersHtml}
    </div>`;
  }

  const cycleBlocks = reports.map(({ cycle, report }) => {
    const supportingTop = report.supporting.slice(0, 3);
    const opposingTop = report.opposing.slice(0, 3);
    const funders = report.topFunders ?? {};

    const supportingBlock = supportingTop.length === 0
      ? `<p class="muted">No supporting independent expenditure in ${cycle} cycle.</p>`
      : `<div class="pac-list">${supportingTop.map(p => fmtPac(p, funders[p.committeeId])).join('')}</div>`;

    const opposingBlock = opposingTop.length === 0
      ? `<p class="muted">No opposing independent expenditure in ${cycle} cycle.</p>`
      : `<div class="pac-list">${opposingTop.map(p => fmtPac(p, funders[p.committeeId])).join('')}</div>`;

    return `<div class="ie-cycle">
<h3 style="margin-top:20px;">${esc(ieCycleLabel(cycle, CURRENT_FEC_CYCLE))}</h3>
<div class="pac-totals">
  <span class="pac-side support">Supporting: ${fmtMoney(report.totalSupporting)}</span>
  <span class="pac-side oppose">Opposing: ${fmtMoney(report.totalOpposing)}</span>
</div>
<h4 style="margin-top:12px;">Supporting Super PACs</h4>
${supportingBlock}
<h4 style="margin-top:12px;">Opposing Super PACs</h4>
${opposingBlock}
</div>`;
  }).join('');

  return sectionShell('sec-outside-spending', 'Outside spending (Super PACs)', `
<p class="lede" style="margin-bottom:8px;">
  Independent expenditure for or against ${esc(m.name)}, by election cycle.
  Uncapped, not coordinated with the candidate. Funders shown where Schedule A is available.
</p>
${unavailableBlock}
${cycleBlocks}
`);
}

export async function buildMemberPage(m: MemberDetail): Promise<void> {
  const [donors, trades, peers, suspiciousPairs, timeline, cosponsorEdges] = await Promise.all([
    fetchTopDonors(m.member_id),
    fetchAllTrades(m.member_id),
    findSharedDonors(m.member_id),
    findSuspiciousTrades(m.member_id, 90),    // discretionary, before-vote only
    fetchTimelineData(m.member_id),
    fetchCosponsorEdgesForMember(m.member_id, 5),
  ]);
  const collapsedSuspicious = collapseTrades(
    suspiciousPairs.filter(p => !BROAD_MARKET_ETFS.includes(p.ticker?.toUpperCase() ?? '')),
  );

  const meta = `<div class="kv">
    <div class="k">Party</div>            <div><span class="tag ${partyClass(m.party ?? '')}">${esc(m.party ?? '?')}</span></div>
    <div class="k">Chamber</div>          <div>${esc(m.chamber ?? '—')}</div>
    <div class="k">State / district</div> <div>${esc(m.state ?? '—')}${m.district ? ` ${esc(m.district)}` : ''}</div>
    <div class="k">Bioguide</div>         <div><span class="muted">${esc(m.bioguide_id ?? '—')}</span></div>
    <div class="k">FEC candidate</div>    <div><span class="muted">${esc(m.fec_candidate_id ?? '—')}</span></div>
  </div>`;

  const bio = m.bio_summary ? `<p class="lede">${esc(m.bio_summary).replace(/Source: congress\.gov\/member\/([A-Z]\d{6})\.$/, (text, id) =>
    id === m.bioguide_id ? `Source: <a class="member" href="https://www.congress.gov/member/${id}">Congress.gov</a>.` : text)}</p>` : '';

  const tradeActivityBlock = renderStoredTradeActivity(m.trade_activity);

  const donorsBlock = donors.length === 0
    ? '<p class="muted">No donors loaded.</p>'
    : `<div class="table-scroll" role="region" aria-label="Top donor records" tabindex="0"><table>
<thead><tr><th>Donor</th><th>Type</th><th class="num">Lifetime amount</th><th>Most recent</th><th>Source</th></tr></thead>
<tbody>${donors.map(d => `
  <tr>
    <td>${esc(d.donor_name)}</td>
    <td><span class="muted">${esc(d.donor_type ?? '—')}</span></td>
    <td class="num">${fmtMoney(Number(d.amount))}</td>
    <td><span class="muted">${esc(d.latest_date ? String(d.latest_date) : '—')}</span></td>
    <td><a class="row-link" href="${esc(safeUrl(d.source_url))}" target="_blank" rel="noopener">FEC</a></td>
  </tr>`).join('')}</tbody>
</table></div>`;

  // The existing surname and committee keyword matcher can misattribute roles.
  const revolvingBlock = sectionShell('sec-revolving', 'Former staff and lobbying',
    '<p class="muted">Withheld in this beta while CivicLens verifies which offices the disclosed roles refer to.</p>');

  const manifest: PublishedManifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  const roster = new Set(manifest.members.map(member => member.slug));
  const published = roster.has(m.member_id) ? roster : undefined;
  const peersBlock = peers.length === 0
    ? '<p class="muted">No shared-donor peers in corpus.</p>'
    : `<div class="table-scroll" role="region" aria-label="Shared donor peers" tabindex="0"><table>
<thead><tr><th>Peer</th><th class="num">Shared donors</th><th class="num">Combined amount</th></tr></thead>
<tbody>${peers.map(p => `
  <tr>
    <td>${peerLabel(p.peer_id, p.peer_name, published)}</td>
    <td class="num">${p.shared_count}</td>
    <td class="num">${fmtMoney(p.combined_amount)}</td>
  </tr>`).join('')}</tbody>
</table></div>`;

  // ── Card renderer for one collapsed trade ───────────────────────────────
  function renderTradeCard(t: TradeRow): string {
    const typeColor = (t.tx_type ?? '').includes('sale') ? '#e07840' : '#4caf7d';
    const typeLabel = t.tx_type ?? '—';
    const holderTag = t.holder && t.holder !== 'self'
      ? `<span class="tag holder-${esc(t.holder)}">${esc(t.holder)}</span>`
      : '';

    const header = `<div class="tc-header">
      <div class="tc-asset">
        ${t.ticker ? `<span style="color:var(--fg);font-weight:600;">${esc(t.ticker)}</span> <span class="dim">— </span>` : ''}${esc((t.asset ?? '').slice(0, 60))}
      </div>
      <div class="tc-meta">
        <span style="color:${typeColor};">${esc(typeLabel)}</span>
        <span class="muted">·</span>
        <span>${esc(t.tx_date ?? '—')}</span>
        ${holderTag ? `<span class="muted">·</span> ${holderTag}` : ''}
        <span class="muted">·</span>
        <span class="dim">${esc(t.amount_band ?? '—')}</span>
        <a class="row-link" href="${esc(safeUrl(t.trade_source_url))}" target="_blank" rel="noopener" style="margin-left:6px;">PTR ↗</a>
      </div>
    </div>`;

    // Votes: show up to 4; closestJurisdiction first (if present), then by days_before_vote
    const voteRows: string[] = [];
    const seen = new Set<string>();
    const ordered = [
      ...(t.closestJurisdiction ? [t.closestJurisdiction] : []),
      t.closest,
      ...t.example_votes,
    ].filter(v => {
      if (seen.has(v.vote_id)) return false;
      seen.add(v.vote_id);
      return true;
    }).slice(0, 4);

    for (const v of ordered) {
      const daysBefore = v.days_before_vote;
      const proxTag = daysBefore === 0
        ? `<span class="tag same-day">same day</span>`
        : `<span class="tag before">${daysBefore}d before</span>`;
      const billLabel = v.bill_title
        ? `<strong>${esc(v.bill_title)}</strong>${v.bill_id ? ` <span class="muted" style="font-size:10px;">${esc(v.bill_id.replace(/-/g,' ').toUpperCase())}</span>` : ''}`
        : esc((v.vote_question ?? '').slice(0, 100));
      const billHref = v.bill_source_url ?? v.vote_source_url ?? '#';

      const signals: string[] = [];
      if (v.member_on_bill_committee) {
        const roleExtra = v.member_committee_role && v.member_committee_role !== 'member'
          ? ` · ${esc(v.member_committee_role)}` : '';
        signals.push(`<span class="tag jurisdiction" title="${esc(v.bill_committees ?? '')}">on committee${roleExtra}</span>`);
      }
      if ((v as any).bill_mentions_ticker) {
        signals.push(`<span class="tag bill-match" title="Bill summary mentions ${esc(t.ticker ?? '')}">bill mentions ticker</span>`);
      }
      const signalHtml = signals.length ? `<span style="margin-left:4px;">${signals.join(' ')}</span>` : '';

      const summary = v.bill_summary
        ? `<div class="dim" style="font-size:11px;margin-top:2px;max-width:580px;">${esc(v.bill_summary.slice(0, 200))}${v.bill_summary.length > 200 ? '…' : ''}</div>`
        : '';

      voteRows.push(`<div class="tc-vote-row">
        ${proxTag}
        <div>
          <a class="row-link" href="${esc(safeUrl(billHref))}" target="_blank" rel="noopener">${billLabel}</a>
          ${signalHtml}
          ${summary}
        </div>
      </div>`);
    }

    if (t.vote_count > ordered.length) {
      voteRows.push(`<div class="dim" style="font-size:11px;margin-top:4px;">+${t.vote_count - ordered.length} more vote${t.vote_count - ordered.length === 1 ? '' : 's'} in window</div>`);
    }

    const votesHtml = voteRows.length > 0
      ? `<div class="tc-votes">${voteRows.join('')}</div>`
      : '';

    return `<div class="trade-card intensity-${rowIntensity(t)}">${header}${votesHtml}</div>`;
  }

  const suspiciousTradesBlock = collapsedSuspicious.length === 0 && trades.length === 0
    ? '<p class="muted">No trades on record in this snapshot.</p>'
    : collapsedSuspicious.length === 0
    ? `<p class="muted">No trades in this snapshot met the focused filters.</p>`
    : collapsedSuspicious.map(renderTradeCard).join('');

  // All trades tab (flat table, regardless of type or proximity)
  const allTradesBlock = trades.length === 0
    ? ''
    : `<div class="table-scroll" role="region" aria-label="Trade disclosure records" tabindex="0"><table>
<thead><tr><th>Date</th><th>Type</th><th>Asset</th><th>Amount band</th><th>Holder</th><th>Sub-account</th><th>Source</th></tr></thead>
<tbody>${trades.map(t => `
  <tr>
    <td>${esc(t.tx_date ? String(t.tx_date) : '')}</td>
    <td>${esc(t.tx_type ?? '')}</td>
    <td>${esc((t.asset ?? '').slice(0, 50))}${t.ticker ? ` <span class="muted">(${esc(t.ticker)})</span>` : ''}</td>
    <td><span class="muted">${esc(t.amount_band ?? '')}</span></td>
    <td>${t.holder && t.holder !== 'self' ? `<span class="tag holder-${esc(t.holder)}">${esc(t.holder)}</span>` : '<span class="muted">self</span>'}</td>
    <td><span class="muted">${esc(t.sub_account ?? '')}</span></td>
    <td><a class="row-link" href="${esc(safeUrl(t.source_url))}" target="_blank" rel="noopener">PTR</a></td>
  </tr>`).join('')}</tbody>
</table></div>`;

  const timelineBlock = buildTimelineBlock(m.member_id, timeline.votes, timeline.trades);
  // A member with no IE rows still gets the current cycle checked, so the empty
  // shell is labeled with the cycle that was actually looked at.
  const ieCycles = await ieCyclesFor(m.member_id);
  const outsideSpendingBlock = await renderOutsideSpending(
    m, ieCycles.length > 0 ? ieCycles : [CURRENT_FEC_CYCLE]);
  const cosponsorBlock = renderCosponsorEmbed(cosponsorEdges, published);
  const patternsBlock = await renderPatterns(m.member_id);
  const glance = await fetchActivityGlance(m.member_id);
  const glanceBlock = renderActivityGlance(glance);
  const tabId = `tabs-${m.member_id.replace(/[^a-z0-9]/g, '-')}`;

  const tradeTableLabel = trades.length === RECENT_TRADES_LIMIT ? 'Most recent trades' : 'All trades';
  const tradesInner = `
<p class="lede" style="margin-bottom:12px;">
  Showing <strong>${collapsedSuspicious.length}</strong> trade${collapsedSuspicious.length === 1 ? '' : 's'} that match the focused filters and occurred <em>before</em> a vote within 90 days.
  The view excludes known broad-market funds and disclosures classified as ETFs, bonds, and similar assets.
  ${trades.length > 0 ? `<a class="row-link" href="#all-trades-tab" onclick="showTab('${esc(tabId)}','all')">Show ${trades.length} recent trade${trades.length === 1 ? '' : 's'} →</a>` : ''}
</p>
<div class="section-tabs" id="${esc(tabId)}" role="tablist" aria-label="Trade views">
  <button type="button" class="section-tab active" id="focused-trades-tab" role="tab" aria-selected="true" aria-controls="focused-trades-panel" onclick="showTab('${esc(tabId)}','focused')" onkeydown="tradeTabKey(event)" data-tab="focused">Focused (before-vote)</button>
  <button type="button" class="section-tab" id="all-trades-tab" role="tab" aria-selected="false" aria-controls="all-trades-panel" tabindex="-1" onclick="showTab('${esc(tabId)}','all')" onkeydown="tradeTabKey(event)" data-tab="all">${tradeTableLabel} (${trades.length})</button>
</div>
<div class="tab-panel active" id="focused-trades-panel" role="tabpanel" aria-labelledby="focused-trades-tab" tabindex="0" data-panel-for="${esc(tabId)}" data-panel="focused">
${suspiciousTradesBlock}
</div>
<div class="tab-panel" id="all-trades-panel" role="tabpanel" aria-labelledby="all-trades-tab" tabindex="0" data-panel-for="${esc(tabId)}" data-panel="all">
<noscript><h3>${tradeTableLabel} (${trades.length})</h3></noscript>
${allTradesBlock || '<p class="muted">No trades on record in this snapshot.</p>'}
</div>
<script>
function showTab(tabGroupId, panelName) {
  document.querySelectorAll('#' + tabGroupId + ' .section-tab').forEach(function(el) {
    const selected = el.dataset.tab === panelName;
    el.classList.toggle('active', selected);
    el.setAttribute('aria-selected', String(selected));
    el.tabIndex = selected ? 0 : -1;
  });
  document.querySelectorAll('[data-panel-for="' + tabGroupId + '"]').forEach(function(el) {
    const selected = el.dataset.panel === panelName;
    el.classList.toggle('active', selected);
    el.hidden = !selected;
  });
}

function tradeTabKey(event) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const current = event.currentTarget;
  const tabs = Array.from(current.parentElement.querySelectorAll('[role="tab"]'));
  const index = tabs.indexOf(current);
  const next = event.key === 'Home' ? tabs[0]
    : event.key === 'End' ? tabs[tabs.length - 1]
    : tabs[(index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
  event.preventDefault();
  next.click();
  next.focus();
}
</script>`;

  const receiptsBlock = renderReceiptsSection(loadThemeGapsOrSentinel(m.member_id));
  const identityBlock = `<h2 id="sec-identity">${esc(m.name)}</h2>\n${meta}\n${bio}\n${tradeActivityBlock}`;
  const glanceSection = sectionShell('sec-glance', 'Activity at a glance', glanceBlock);
  const timelineSection = sectionShell('sec-timeline', 'Timeline',
    `<p class="lede" style="margin-bottom:8px;">Votes (circles, top row) and trades (diamonds, bottom row) plotted on the same axis. Hover for detail. One dot per month — most significant vote shown (Nay preferred over Yea).</p>\n<noscript><p>The interactive timeline requires JavaScript. See <a class="row-link" href="#sec-receipts">trade timing</a> or <a class="row-link" href="#sec-trades">the trade table</a>.</p></noscript>\n${timelineBlock}`);
  const tradesSection = sectionShell('sec-trades', 'Trades & bills', tradesInner);
  const donorsSection = sectionShell('sec-donors', 'Top donors (lifetime, 4-cycle FEC union)', donorsBlock);
  const peersSection = sectionShell('sec-peers', 'Shared-donor peers in corpus', peersBlock);
  const patternsSection = sectionShell('sec-patterns', 'Patterns', patternsBlock);
  const cosponsorSection = sectionShell('sec-cosponsor', 'Co-sponsorship', cosponsorBlock);

  const body = assembleMemberBody({
    'sec-identity': identityBlock,
    'sec-glance': glanceSection,
    'sec-receipts': receiptsBlock,
    'sec-coherence': sectionShell('sec-coherence', 'Per-theme coherence', '<p class="muted">This beta does not include a per-theme coherence score.</p>'),
    'sec-money-votes': renderMoneyVotesSection(await fetchMoneyVotes(m.member_id)),
    'sec-timeline': timelineSection,
    'sec-trades': tradesSection,
    'sec-donors': donorsSection,
    'sec-revolving': revolvingBlock,
    'sec-outside-spending': outsideSpendingBlock,
    'sec-peers': peersSection,
    'sec-patterns': patternsSection,
    'sec-cosponsor': cosponsorSection,
  }) + '\n<p style="margin-top: 32px;"><a class="row-link" href="../index.html">← All profiles</a></p>';

  const html = layout(`CivicLens — ${m.name}`, `<a href="../index.html">All profiles</a> · ${esc(m.name)}`, profileNavigation() + '\n' + body, true);
  writeFileSync(resolve(MEMBERS_DIR, `${m.member_id}.html`), html);
  console.log(`  ✓ site/members/${m.member_id}.html  (${donors.length}d ${trades.length}t ${collapsedSuspicious.length} focused trades ${peers.length}peers)`);
}

// ─── Co-sponsorship network page ────────────────────────────────────────────

async function buildNetwork(): Promise<void> {
  const edges = await cosponsorNetwork();

  const nodeMap = new Map<string, { id: string; name: string; party: string | null }>();
  for (const e of edges) {
    if (!nodeMap.has(e.source_id)) nodeMap.set(e.source_id, { id: e.source_id, name: e.source_name, party: e.source_party });
    if (!nodeMap.has(e.target_id)) nodeMap.set(e.target_id, { id: e.target_id, name: e.target_name, party: e.target_party });
  }
  const nodes = [...nodeMap.values()];

  // Serialize to JSON — all string values from DB, safe for embedding in <script>
  const graphJson = safeJson({ nodes, edges });

  // Client-side dynamic HTML is assembled via escHtml(), which entity-encodes
  // interpolated values before they reach innerHTML. Note: escHtml does NOT
  // URL-allowlist, so client-assembled href slots rely on the source_url data
  // being http(s) — server-side hrefs go through safeUrl(); the client-side
  // equivalents are tracked as follow-up hardening.
  const clientScript = `
(function() {
  const GRAPH = ${graphJson};
  const partyColor = p => {
    if (!p) return '#9aa0a6';
    if (p.startsWith('D')) return '#5b9ed8';
    if (p.startsWith('R')) return '#d65a5a';
    if (p.startsWith('I')) return '#b88a3f';
    return '#9aa0a6';
  };

  function escHtml(s) {
    return String(s ?? '')
      .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
      .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  }

  function renderEdgeTable(edges) {
    const rows = document.getElementById('edge-rows');
    const cells = edges.slice(0, 200).map(e => {
      const samples = e.bill_titles.slice(0, 3).map((t, i) => t || e.bill_ids[i]).filter(Boolean);
      return '<tr>'
        + '<td><a class="member" href="members/' + escHtml(e.source_id) + '.html">' + escHtml(e.source_name) + '</a></td>'
        + '<td><a class="member" href="members/' + escHtml(e.target_id) + '.html">' + escHtml(e.target_name) + '</a></td>'
        + '<td class="num">' + escHtml(e.shared_bills) + '</td>'
        + '<td class="dim" style="font-size:11px;">' + samples.map(s => escHtml(s.slice(0,60))).join('<br>') + '</td>'
        + '</tr>';
    });
    rows.textContent = '';
    rows.insertAdjacentHTML('beforeend', cells.join(''));
    document.getElementById('edge-count').textContent = '(' + edges.length + ')';
  }
  renderEdgeTable(GRAPH.edges);

  const script = document.createElement('script');
  script.src = 'https://cdn.jsdelivr.net/npm/d3@7/dist/d3.min.js';
  script.onload = () => initGraph(GRAPH);
  document.head.appendChild(script);

  let selectedId = null;

  window.clearDetail = function() {
    selectedId = null;
    document.getElementById('detail').style.display = 'none';
    renderEdgeTable(GRAPH.edges);
    document.querySelectorAll('#graph circle').forEach(c => c.style.opacity = '1');
  };

  function showDetail(nodeId) {
    selectedId = nodeId;
    const node = GRAPH.nodes.find(n => n.id === nodeId);
    const myEdges = GRAPH.edges.filter(e => e.source_id === nodeId || e.target_id === nodeId);
    myEdges.sort((a, b) => b.shared_bills - a.shared_bills);

    document.getElementById('detail-name').textContent = node.name;
    document.getElementById('detail-sub').textContent = myEdges.length + ' co-sponsor connection' + (myEdges.length === 1 ? '' : 's') + ' in corpus';
    const tbody = document.getElementById('detail-rows');
    const rows = myEdges.map(e => {
      const partnerId   = e.source_id === nodeId ? e.target_id   : e.source_id;
      const partnerName = e.source_id === nodeId ? e.target_name : e.source_name;
      const samples = e.bill_titles.slice(0, 3).map((t, i) => t || e.bill_ids[i]).filter(Boolean);
      return '<tr>'
        + '<td><a class="member" href="members/' + escHtml(partnerId) + '.html">' + escHtml(partnerName) + '</a></td>'
        + '<td class="num">' + escHtml(e.shared_bills) + '</td>'
        + '<td class="dim" style="font-size:11px;">' + samples.map(s => escHtml(s.slice(0,70))).join('<br>') + '</td>'
        + '</tr>';
    });
    tbody.textContent = '';
    tbody.insertAdjacentHTML('beforeend', rows.join(''));
    document.getElementById('detail').style.display = '';
    renderEdgeTable(myEdges);
  }

  function initGraph(data) {
    const container = document.getElementById('graph');
    const W = container.clientWidth, H = container.clientHeight;
    const maxWeight = Math.max(...data.edges.map(e => e.shared_bills), 1);

    const svg = d3.select('#graph').append('svg')
      .attr('width', W).attr('height', H)
      .style('background', '#0e1014');

    const g = svg.append('g');
    svg.call(d3.zoom().scaleExtent([0.2, 8]).on('zoom', ev => g.attr('transform', ev.transform)));

    const link = g.append('g').selectAll('line')
      .data(data.edges)
      .join('line')
      .attr('stroke', '#2a2e35')
      .attr('stroke-width', d => Math.max(1, Math.sqrt(d.shared_bills / maxWeight) * 4))
      .attr('stroke-opacity', 0.7);

    const nodeGroup = g.append('g').selectAll('g')
      .data(data.nodes)
      .join('g')
      .attr('cursor', 'pointer')
      .call(d3.drag()
        .on('start', (ev, d) => { if (!ev.active) sim.alphaTarget(0.3).restart(); d.fx = d.x; d.fy = d.y; })
        .on('drag',  (ev, d) => { d.fx = ev.x; d.fy = ev.y; })
        .on('end',   (ev, d) => { if (!ev.active) sim.alphaTarget(0); d.fx = null; d.fy = null; }))
      .on('click', (ev, d) => { ev.stopPropagation(); showDetail(d.id); });

    nodeGroup.append('circle')
      .attr('r', d => {
        const deg = data.edges.filter(e => e.source_id === d.id || e.target_id === d.id).length;
        return Math.max(5, Math.min(18, 4 + deg * 1.5));
      })
      .attr('fill', d => partyColor(d.party))
      .attr('fill-opacity', 0.85)
      .attr('stroke', '#0e1014')
      .attr('stroke-width', 1.5);

    nodeGroup.append('text')
      .attr('dy', '-10')
      .attr('text-anchor', 'middle')
      .attr('font-size', '10px')
      .attr('fill', '#9aa0a6')
      .attr('pointer-events', 'none')
      .text(d => d.name.split(' ').pop());

    const sim = d3.forceSimulation(data.nodes)
      .force('link', d3.forceLink(
        data.edges.map(e => ({ source: e.source_id, target: e.target_id, value: e.shared_bills }))
      ).id(d => d.id).distance(d => Math.max(40, 120 - d.value * 4)).strength(0.6))
      .force('charge', d3.forceManyBody().strength(-180))
      .force('center', d3.forceCenter(W / 2, H / 2))
      .force('collision', d3.forceCollide(22))
      .on('tick', () => {
        link
          .attr('x1', d => d.source.x).attr('y1', d => d.source.y)
          .attr('x2', d => d.target.x).attr('y2', d => d.target.y);
        nodeGroup.attr('transform', d => 'translate(' + d.x + ',' + d.y + ')');
      });

    svg.on('click', () => { if (selectedId) clearDetail(); });
  }
})();
`;

  const graphSection = edges.length === 0
    ? '<div class="notice">No bills loaded yet. Run the pipeline with a researcher that fetches bills first.</div>'
    : `<div id="graph" style="width:100%;height:520px;border:1px solid var(--line);border-radius:4px;overflow:hidden;margin-bottom:24px;"></div>
<div id="detail" style="display:none;">
  <h2 id="detail-name" style="margin-bottom:8px;"></h2>
  <p class="lede" id="detail-sub" style="margin:0 0 12px;"></p>
  <table id="detail-table">
    <thead><tr><th>Partner</th><th class="num">Shared bills</th><th>Bills</th></tr></thead>
    <tbody id="detail-rows"></tbody>
  </table>
  <button onclick="clearDetail()" style="margin-top:12px;background:none;border:1px solid var(--line);color:var(--fg-dim);padding:4px 10px;border-radius:3px;cursor:pointer;font-size:12px;">Clear selection</button>
</div>
<h2>All edges <span id="edge-count" class="muted" style="font-weight:400;font-size:13px;">(${esc(edges.length)})</span></h2>
<table>
  <thead><tr><th>Member A</th><th>Member B</th><th class="num">Shared bills</th><th>Sample bills</th></tr></thead>
  <tbody id="edge-rows"></tbody>
</table>
<script>${clientScript}<\/script>`;

  const body = `
<h2>Co-sponsorship network</h2>
<p class="lede">Each node is a member in the corpus. An edge means they both appear on the same bill (as sponsor or co-sponsor). Edge weight = number of shared bills. Drag to reposition; scroll to zoom. Click a node to filter the table below.</p>
${graphSection}
<p style="margin-top: 32px;"><a class="row-link" href="index.html">← back to corpus</a></p>
`;

  const html = layout('CivicLens — Co-sponsorship Network', `<a href="index.html">Corpus</a> · Co-sponsorship network`, body);
  writeFileSync(resolve(OUT_DIR, 'network.html'), html);
  console.log(`  ✓ site/network.html  (${nodes.length} nodes, ${edges.length} edges)`);
}

// ─── Trade ↔ bill nexus feed ──────────────────────────────────────────────

function proximityLabel(daysBefore: number): string {
  if (daysBefore === 0) return 'same day';
  return `${daysBefore}d before`;
}

function srcLink(url: string | null, label: string): string {
  if (!url) return '';
  return `<a class="row-link" href="${esc(safeUrl(url))}" target="_blank" rel="noopener" style="font-size:11px;">${esc(label)}</a>`;
}

function nexusRowHtml(r: NexusRow): string {
  const tradeAmt = r.amount_band ? ` · ${esc(r.amount_band)}` : '';
  const tradeDate = r.tx_date ? ` · ${esc(r.tx_date)}` : '';
  const trade = `<strong>${esc((r.tx_type ?? 'trade'))}</strong> ${esc(r.ticker)}${tradeAmt}${tradeDate}`;
  const sector = `${esc(r.theme)}${r.sic_description ? `<br><span class="dim" style="font-size:11px;">${esc(r.sic_description)}</span>` : ''}`;
  const billLink = r.bill_source_url
    ? `<a class="row-link" href="${esc(safeUrl(r.bill_source_url))}" target="_blank" rel="noopener">${esc(r.bill_title)}</a>`
    : esc(r.bill_title);
  const votePos = r.vote_position ? ` · voted <strong>${esc(r.vote_position)}</strong>` : '';
  const voteDate = r.vote_date ? ` ${esc(r.vote_date)}` : '';
  const links = [srcLink(r.trade_source_url, 'filing'), srcLink(r.vote_source_url, 'vote'), srcLink(r.bill_source_url, 'bill')].filter(Boolean).join(' · ');
  return '<tr>'
    + `<td class="num" style="white-space:nowrap;">${esc(proximityLabel(r.days_before_vote))}</td>`
    + `<td><a class="member" href="${memberHref(r.member_id, 'members/')}">${esc(r.member_name)}</a></td>`
    + `<td>${trade}</td>`
    + `<td>${sector}</td>`
    + `<td>${billLink}<br><span class="dim" style="font-size:11px;">${esc(r.bill_id)}${votePos}${voteDate}</span></td>`
    + `<td class="dim" style="font-size:11px;white-space:nowrap;">${links}</td>`
    + '</tr>';
}

async function buildNexus(): Promise<void> {
  const rows = await tradeBillNexus();
  const RENDER_CAP = 300;
  const shown = rows.slice(0, RENDER_CAP);
  const members = new Set(rows.map(r => r.member_id)).size;
  const bills = new Set(rows.map(r => r.bill_id)).size;

  // ── Per-member loop aggregation for the D3 multipartite graph ──────────────
  // rows arrive sorted by proximity (closest first). Keep each member's closest
  // distinct (ticker, bill) loops, capped, so every member renders legibly —
  // a full subgraph (Pelosi: 168 bills) would be an unreadable hairball.
  type Loop = { t: string; theme: string; b: string; title: string; vp: string | null;
                d: number; tu: string | null; vu: string | null; bu: string | null };
  const LOOP_CAP = 40;
  const byMember = new Map<string, { name: string; loops: Loop[]; seen: Set<string> }>();
  for (const r of rows) {
    let m = byMember.get(r.member_id);
    if (!m) { m = { name: r.member_name, loops: [], seen: new Set() }; byMember.set(r.member_id, m); }
    const key = r.ticker + '|' + r.bill_id;
    if (m.seen.has(key) || m.loops.length >= LOOP_CAP) continue;
    m.seen.add(key);
    m.loops.push({ t: r.ticker, theme: r.theme, b: r.bill_id, title: r.bill_title,
                   vp: r.vote_position, d: r.days_before_vote,
                   tu: r.trade_source_url, vu: r.vote_source_url, bu: r.bill_source_url });
  }
  const nexusObj: Record<string, { name: string; loops: Loop[] }> = {};
  for (const [id, m] of byMember) nexusObj[id] = { name: m.name, loops: m.loops };
  const nexusJson = safeJson(nexusObj);
  const memberOpts = [...byMember.entries()]
    .sort((a, b) => b[1].loops.length - a[1].loops.length || a[0].localeCompare(b[0]))
    .map(([id, m]) => ({ id, name: m.name, n: m.loops.length }));
  const defaultMember = byMember.has('nancy-pelosi') ? 'nancy-pelosi' : (memberOpts[0]?.id ?? '');

  const themeColors: Record<string, string> = {
    'Tech & Semiconductors': '#5b9ed8', 'Energy': '#d6a15a', 'Banks & Finance': '#6fae7d',
    'Payments': '#8bd0c4', 'Industrials': '#b08968', 'Retail & Consumer': '#c98bb0',
    'Transportation': '#7f9cc4', 'Media & Telecom': '#cf7b7b', 'Materials & Mining': '#9c8f6f',
    'Pharma & Health': '#9d8bd0', 'Defense & Aerospace': '#c0c07a', 'Real Estate': '#7ab0a0',
  };

  const graphScript = `
(function() {
  const NEXUS = ${nexusJson};
  const THEME = ${safeJson(themeColors)};
  const MEMBER_COLOR = '#e8c45a', BILL_COLOR = '#7d8794';
  let sim = null;

  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
      .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  }

  function buildData(memberId) {
    const m = NEXUS[memberId];
    const nodes = [], idx = new Map(), links = [];
    function add(id, label, type, theme, n) {
      if (!idx.has(id)) { idx.set(id, true); nodes.push({ id: id, label: label, type: type, theme: theme || null, n: n || 0 }); }
    }
    const mId = 'M:' + memberId;
    add(mId, m.name, 'member');
    const tCount = {}, mtSeen = {}, mbSeen = {};
    m.loops.forEach(function(lp){ tCount[lp.t] = (tCount[lp.t]||0)+1; });
    m.loops.forEach(function(lp){
      const tId = 'T:' + lp.t, bId = 'B:' + lp.b;
      add(tId, lp.t, 'ticker', lp.theme, tCount[lp.t]);
      add(bId, lp.title, 'bill');
      if (!mtSeen[tId]) { mtSeen[tId] = 1; links.push({ source: mId, target: tId, kind: 'trade' }); }
      if (!mbSeen[bId]) { mbSeen[bId] = 1; links.push({ source: mId, target: bId, kind: 'vote' }); }
      links.push({ source: tId, target: bId, kind: 'rel', d: lp.d, vp: lp.vp, tu: lp.tu, vu: lp.vu, bu: lp.bu, ticker: lp.t, title: lp.title, bill: lp.b });
    });
    return { nodes: nodes, links: links };
  }

  function nodeColor(d) {
    if (d.type === 'member') return MEMBER_COLOR;
    if (d.type === 'bill') return BILL_COLOR;
    return THEME[d.theme] || '#9aa0a6';
  }
  function nodeRadius(d) {
    if (d.type === 'member') return 16;
    if (d.type === 'ticker') return Math.max(7, Math.min(16, 5 + d.n * 1.4));
    return 5;
  }

  function showDetail(html) {
    const el = document.getElementById('nx-detail');
    el.textContent = ''; el.insertAdjacentHTML('beforeend', html); el.style.display = '';
  }

  function render(memberId) {
    const data = buildData(memberId);
    const host = document.getElementById('nx-graph');
    host.textContent = '';
    if (sim) sim.stop();
    const W = host.clientWidth, H = host.clientHeight;
    const svg = d3.select('#nx-graph').append('svg').attr('width', W).attr('height', H).style('background', '#0e1014');
    const g = svg.append('g');
    svg.call(d3.zoom().scaleExtent([0.3, 6]).on('zoom', function(ev){ g.attr('transform', ev.transform); }));

    const link = g.append('g').selectAll('line').data(data.links).join('line')
      .attr('stroke', function(d){ return d.kind === 'rel' ? '#d6a15a' : '#33373f'; })
      .attr('stroke-width', function(d){ return d.kind === 'rel' ? 1.6 : 1; })
      .attr('stroke-opacity', function(d){ return d.kind === 'rel' ? 0.8 : 0.45; })
      .attr('stroke-dasharray', function(d){ return d.kind === 'vote' ? '3,3' : null; })
      .attr('cursor', function(d){ return d.kind === 'rel' ? 'pointer' : 'default'; })
      .on('click', function(ev, d){ if (d.kind === 'rel') { ev.stopPropagation(); applyEdgeSelection(d); showLoop(d); } });

    const node = g.append('g').selectAll('g').data(data.nodes).join('g').attr('cursor', 'pointer')
      .call(d3.drag()
        .on('start', function(ev, d){ if (!ev.active) sim.alphaTarget(0.3).restart(); d.fx = d.x; d.fy = d.y; })
        .on('drag',  function(ev, d){ d.fx = ev.x; d.fy = ev.y; })
        .on('end',   function(ev, d){ if (!ev.active) sim.alphaTarget(0); if (d.type !== 'member') { d.fx = null; d.fy = null; } }))
      .on('click', function(ev, d){ ev.stopPropagation(); applySelection(d.id); pulse(d); showNode(d, data); });

    node.append('circle').attr('r', nodeRadius).attr('fill', nodeColor)
      .attr('fill-opacity', 0.9).attr('stroke', '#0e1014').attr('stroke-width', 1.5);
    node.append('text')
      .attr('dy', function(d){ return d.type === 'bill' ? 3 : -nodeRadius(d) - 4; })
      .attr('text-anchor', 'middle').attr('font-size', function(d){ return d.type === 'member' ? '12px' : '10px'; })
      .attr('fill', function(d){ return d.type === 'bill' ? 'transparent' : '#c8ccd2'; })
      .attr('pointer-events', 'none')
      .text(function(d){ return d.type === 'ticker' ? d.label : (d.type === 'member' ? d.label : ''); });

    const mNode = data.nodes[0];
    mNode.fx = W / 2; mNode.fy = H / 2;
    sim = d3.forceSimulation(data.nodes)
      .force('link', d3.forceLink(data.links).id(function(d){ return d.id; })
        .distance(function(l){ return l.kind === 'rel' ? 55 : 110; }).strength(0.5))
      .force('charge', d3.forceManyBody().strength(-160))
      .force('collision', d3.forceCollide(14))
      .on('tick', function(){
        link.attr('x1', function(d){ return d.source.x; }).attr('y1', function(d){ return d.source.y; })
            .attr('x2', function(d){ return d.target.x; }).attr('y2', function(d){ return d.target.y; });
        node.attr('transform', function(d){ return 'translate(' + d.x + ',' + d.y + ')'; });
      });

    function neighborsOf(id){
      const set = new Set([id]);
      data.links.forEach(function(l){ const s = l.source.id || l.source, t = l.target.id || l.target;
        if (s === id) set.add(t); if (t === id) set.add(s); });
      return set;
    }
    function applySelection(id){
      const keep = neighborsOf(id);
      node.transition().duration(150).attr('opacity', function(d){ return keep.has(d.id) ? 1 : 0.12; });
      link.transition().duration(150)
        .attr('stroke-opacity', function(l){ const s=l.source.id||l.source, t=l.target.id||l.target; return (s===id||t===id) ? (l.kind==='rel'?1:0.75) : 0.04; })
        .attr('stroke-width', function(l){ const s=l.source.id||l.source, t=l.target.id||l.target; const on=(s===id||t===id); return on ? (l.kind==='rel'?3:1.6) : (l.kind==='rel'?1.6:1); });
      node.select('circle').attr('stroke', function(d){ return d.id===id ? '#ffffff' : '#0e1014'; }).attr('stroke-width', function(d){ return d.id===id ? 2.5 : 1.5; });
    }
    function applyEdgeSelection(sel){
      const s = sel.source.id || sel.source, t = sel.target.id || sel.target; const keep = new Set([s,t]);
      node.transition().duration(150).attr('opacity', function(d){ return keep.has(d.id) ? 1 : 0.12; });
      link.transition().duration(150)
        .attr('stroke-opacity', function(x){ return x===sel ? 1 : 0.04; })
        .attr('stroke-width', function(x){ return x===sel ? 3.5 : (x.kind==='rel'?1.6:1); });
      node.select('circle').attr('stroke', function(d){ return keep.has(d.id) ? '#ffffff' : '#0e1014'; }).attr('stroke-width', function(d){ return keep.has(d.id) ? 2.5 : 1.5; });
    }
    function clearSel(){
      node.transition().duration(150).attr('opacity', 1);
      link.transition().duration(150)
        .attr('stroke-opacity', function(l){ return l.kind==='rel'?0.8:0.45; })
        .attr('stroke-width', function(l){ return l.kind==='rel'?1.6:1; });
      node.select('circle').attr('stroke', '#0e1014').attr('stroke-width', 1.5);
    }
    function pulse(d){
      node.filter(function(n){ return n.id === d.id; }).select('circle')
        .transition().duration(130).attr('r', nodeRadius(d) * 1.7)
        .transition().duration(200).attr('r', nodeRadius(d));
    }

    svg.on('click', function(){ clearSel(); showDetail('<span class="dim">Click a ticker, bill, or the amber relevance edge to inspect a loop.</span>'); });
    showDetail('<span class="dim">' + escHtml(NEXUS[memberId].name) + ' — ' + data.nodes.filter(function(n){return n.type==='ticker';}).length + ' sectors, ' + data.nodes.filter(function(n){return n.type==='bill';}).length + ' bills. Click a node or amber edge.</span>');
  }

  function showLoop(d) {
    const prox = d.d === 0 ? 'same day' : d.d + 'd before vote';
    const vote = d.vp ? ' · voted <strong>' + escHtml(d.vp) + '</strong>' : '';
    const parts = [];
    if (d.tu) parts.push('<a class="row-link" href="' + escHtml(d.tu) + '" target="_blank" rel="noopener">filing</a>');
    if (d.vu) parts.push('<a class="row-link" href="' + escHtml(d.vu) + '" target="_blank" rel="noopener">vote</a>');
    if (d.bu) parts.push('<a class="row-link" href="' + escHtml(d.bu) + '" target="_blank" rel="noopener">bill</a>');
    showDetail('<strong>' + escHtml(d.ticker) + '</strong> &cap; <strong>' + escHtml(d.title) + '</strong>'
      + '<br><span class="dim" style="font-size:12px;">' + escHtml(prox) + vote + ' · ' + escHtml(d.bill) + '</span>'
      + '<div style="margin-top:6px;font-size:12px;">' + parts.join(' · ') + '</div>');
  }

  function showNode(d, data) {
    if (d.type === 'bill') {
      const rels = data.links.filter(function(l){ return l.kind === 'rel' && (l.target.id === d.id || l.target === d.id); });
      if (rels[0]) { showLoop(rels[0]); return; }
    }
    if (d.type === 'ticker') {
      const rels = data.links.filter(function(l){ return l.kind === 'rel' && (l.source.id === d.id || l.source === d.id); });
      showDetail('<strong>' + escHtml(d.label) + '</strong> <span class="dim">(' + escHtml(d.theme || '') + ')</span> — relevant to ' + rels.length + ' bill' + (rels.length === 1 ? '' : 's') + ' this member voted on.');
      return;
    }
    showDetail('<strong>' + escHtml(d.label) + '</strong>');
  }

  function boot() {
    const sel = document.getElementById('nx-member');
    sel.addEventListener('change', function(){ render(sel.value); });
    render(sel.value);
  }
  const s = document.createElement('script');
  s.src = 'https://cdn.jsdelivr.net/npm/d3@7/dist/d3.min.js';
  s.onload = boot;
  document.head.appendChild(s);
})();
`;

  const graphSection = rows.length === 0 ? '' : `
<h2 style="margin-bottom:6px;">The loop, drawn</h2>
<p class="lede" style="margin-bottom:10px;">A member's closest loops as a multipartite graph: the <span style="color:#e8c45a;">member</span> ▸ the <span style="color:#5b9ed8;">tickers</span> they traded (sized by how many of their votes the sector touches) ▸ the <span style="color:#7d8794;">bills</span> they voted on. The amber edge is the sector ∩ bill-topic intersection — click it (or a node) to see the loop and its sources. Showing each member's ${LOOP_CAP} closest loops; the full list is in the table below.</p>
<div style="margin-bottom:10px;">
  <label for="nx-member" class="muted" style="font-size:13px;">Member: </label>
  <select id="nx-member" style="background:#181b20;color:var(--fg);border:1px solid var(--line);border-radius:3px;padding:4px 8px;font-size:13px;">
    ${memberOpts.map(o => `<option value="${esc(o.id)}"${o.id === defaultMember ? ' selected' : ''}>${esc(o.name)} (${esc(o.n)})</option>`).join('')}
  </select>
</div>
<div id="nx-graph" style="width:100%;height:520px;border:1px solid var(--line);border-radius:4px;overflow:hidden;"></div>
<div id="nx-detail" style="margin:10px 0 28px;min-height:20px;font-size:13px;"></div>
<script>${graphScript}<\/script>`;

  const feed = rows.length === 0
    ? '<div class="notice">No trade↔bill nexus instances yet. Run the relevance-edge loaders (--load-ticker-sectors, --load-bill-subjects, --load-sector-crosswalk) first.</div>'
    : `<table>
  <thead><tr>
    <th class="num">Before vote</th><th>Member</th><th>Trade</th><th>Sector</th><th>Bill (vote)</th><th>Sources</th>
  </tr></thead>
  <tbody>${shown.map(nexusRowHtml).join('')}</tbody>
</table>
${rows.length > RENDER_CAP ? `<p class="muted" style="margin-top:12px;">Showing the ${RENDER_CAP} closest of ${esc(rows.length)} nexus instances.</p>` : ''}`;

  const body = `
<h2>Trade ↔ bill nexus</h2>
<p class="lede">Each row is a trade whose company's industry sector intersects the topic of a bill the same member later voted on — a closed loop of <strong>trade → relevant bill → vote</strong>. Relevance is deterministic (the company's SEC sector vs. the bill's Congress.gov policy area), and every edge links to its primary source. No suspicion score is assigned: proximity is shown as a raw fact and you draw your own conclusions. Ranked by how close the trade was to the vote.</p>
<p class="lede" style="margin-bottom:24px;"><span class="muted">${esc(rows.length)} nexus instances · ${esc(members)} members · ${esc(bills)} bills.</span></p>
${graphSection}
${feed}
<p style="margin-top: 32px;"><a class="row-link" href="index.html">← back to corpus</a></p>
`;

  const html = layout('CivicLens — Trade ↔ Bill Nexus', `<a href="index.html">Corpus</a> · Trade ↔ bill nexus`, body);
  writeFileSync(resolve(OUT_DIR, 'nexus.html'), html);
  console.log(`  ✓ site/nexus.html  (${rows.length} nexus instances, ${members} members, ${bills} bills)`);
}

// ─── Main ───────────────────────────────────────────────────────────────────

// ─── Methodology page ───────────────────────────────────────────────────────
// Static, render-only. Assembled from the same PATTERN_META / PATTERN_LABELS the
// flag cards use, so the detector catalogue here never drifts from what renders
// on profiles. No DB reads, no schema dependency.
async function buildMethodology(): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true });
  const detectorBlocks = Object.keys(PATTERN_META)
    .map(key => {
      const label = PATTERN_LABELS[key] ?? key;
      const meta = PATTERN_META[key];
      return `<div class="trade-card flag-card" style="margin-bottom:14px;">
  <div class="tc-header"><div class="tc-asset">${esc(label)}</div><div class="tc-meta"><span class="muted">${esc(key)}</span></div></div>
  <div class="fc-mech">How measured: ${esc(meta.mechanism)}</div>
  <div class="fc-caveat">What this doesn't show: ${esc(meta.caveat)}</div>
</div>`;
    })
    .join('\n');

  const body = `
<h2>Methodology</h2>
<p class="lede" style="max-width:760px;">CivicLens assembles disclosed trades, recorded votes, bill sponsorships, and campaign finance records for selected members of Congress. Coverage varies by source. The latest recorded trade or vote date on a profile does not establish that all records through that date are included.</p>

<h2 id="how-flags-are-scored">How to read a flag</h2>
<div class="how-to-read">
  <ul>
    <li><strong>Timing flags are descriptive counts.</strong> They summarize trades within a defined window before a vote. A committee handling a bill and a bill naming a company are different kinds of matches. A committee match can occur without the bill naming the traded company.</li>
    <li><strong>Visual weight reflects the rule used for the flag.</strong> A highlighted card can represent more matches or a different type of match. The timing flags shown in this beta have no confirmatory statistical result.</li>
    <li><strong>Trade–vote receipts use a separate calendar comparison.</strong> These pair a trade and a later vote through a shared topic and, where scoring is available, compare the gap with gaps from shuffled trade dates. This comparison applies to the individual pairs shown in that section.</li>
    <li>The detector identifies reproducible patterns in available data. It does not establish causation or statistical significance.</li>
  </ul>
</div>

<h2 id="detectors">Detector rules</h2>
${detectorBlocks}

<h2 id="rejected">Detectors we tested and rejected</h2>
<p class="lede" style="max-width:760px;">These candidate detectors were tested against preregistered comparison models. The results did not support using them for public flags.</p>

<div class="trade-card flag-card" style="margin-bottom:14px;">
  <div class="tc-header"><div class="tc-asset">District contracts ↔ trades (industry level)</div><div class="tc-meta"><span class="muted">rejected 2026-07-16 · p = 0.48</span></div></div>
  <div class="fc-mech">Hypothesis: members trade the industries that receive federal contract dollars in their own district. Tested by mapping USAspending contract dollars (33 House districts, CY2023–25) to industry themes and comparing each member's trades against their district's contract mix, with a member↔district shuffle as the null.</div>
  <div class="fc-caveat">Why it failed: defense and aerospace dominate the contract mix of nearly every district, and congressional portfolios hold the same large caps — so shuffled member↔district pairs "matched" as often as real ones (p = 0.48). Industry-level matching carries no district-specific information.</div>
</div>

<div class="trade-card flag-card" style="margin-bottom:14px;">
  <div class="tc-header"><div class="tc-asset">District contracts ↔ trades (exact company)</div><div class="tc-meta"><span class="muted">rejected 2026-07-19 · p = 0.74 / 0.38</span></div></div>
  <div class="fc-mech">Hypothesis: members trade the specific companies receiving federal contracts performed in their district. Tested by resolving 57,199 district contract recipients to stock tickers via SAM.gov corporate hierarchy and SEC issuer records — 397 recipient→ticker links hand-confirmed under a curation protocol blinded to members, districts, dollars, and outcomes — then comparing overlap breadth and dollar exposure against a 2,000-permutation member↔district shuffle. Tickers receiving contracts in over a third of districts were excluded up front as uninformative. A negative control (scrambled ticker identities, 20 replicates) returned 0 false positives, confirming the instrument works.</div>
  <div class="fc-caveat">Why it failed: observed overlap was indistinguishable from — on the breadth measure, below — what random district assignment produces (p = 0.74 breadth, p = 0.38 dollars). Statistical power was limited: only 9 of 33 harvested members traded individual stocks in the window. The full audit trail — blind worklist, every accepted and rejected identity link, the pre-registered analysis code, and the run transcript — is in the public repository.</div>
</div>

<p style="max-width:760px;">Neither result proves the absence of a relationship between congressional trading and federal contracting. Each means one specific, honestly-tested method found nothing stronger than chance — and was retired instead of adjusted until it "worked."</p>

<h2 id="sources">Sources and coverage</h2>
<p class="lede" style="max-width:760px;">Sources for this snapshot include Congress.gov for legislation and bill summaries, official House Clerk and Senate roll-call records for votes, OpenFEC for campaign finance, and House Clerk and Senate electronic disclosures for trades. Donor-theme comparisons use third-party industry classifications derived from FEC records. Former-staff links to Senate lobbying disclosures are withheld while office identities are verified.</p>

<p style="margin-top: 32px;"><a class="row-link" href="index.html">← back to corpus</a></p>
`;

  const html = layout('CivicLens — Methodology', `<a href="index.html">Corpus</a> · Methodology`, body);
  writeFileSync(resolve(OUT_DIR, 'methodology.html'), html);
  console.log('  ✓ site/methodology.html');
}

// Launch landing (public front door) — a pure function of the committed
// published-members manifest; no DB access (ADR 0002 §C).
const MANIFEST_PATH = resolve(
  fileURLToPath(new URL('.', import.meta.url)), 'published-members.json');

export async function buildLanding(): Promise<void> {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as PublishedManifest;
  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(resolve(OUT_DIR, 'landing.html'), renderLanding(manifest));
  console.log(`  ✓ site/landing.html  (${manifest.members.length} published member${manifest.members.length === 1 ? '' : 's'})`);
}

export async function buildAll(): Promise<void> {
  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });
  if (!existsSync(MEMBERS_DIR)) mkdirSync(MEMBERS_DIR, { recursive: true });

  console.log('Building CivicLens site…\n');
  if (existsSync(MANIFEST_PATH)) await buildLanding();
  await buildIndex();
  await buildMethodology();
  await buildNetwork();
  await buildNexus();
  const overview = await fetchOverview();
  for (const m of overview) {
    const detail = await fetchMember(m.member_id);
    if (detail) await buildMemberPage(detail);
  }
  console.log(`\nDone. Output at ${OUT_DIR}/index.html`);
  const summary = await memberTradeSummary();
  if (summary.length > 0) {
    console.log(`\nTrade-loaded members: ${summary.map(s => `${s.name}(${s.total_trades})`).join(', ')}`);
  }
}

// Rebuild a single member page (dev loop) without index/methodology/network/nexus.
export async function buildOne(memberId: string): Promise<void> {
  if (!existsSync(MEMBERS_DIR)) mkdirSync(MEMBERS_DIR, { recursive: true });
  const detail = await fetchMember(memberId);
  if (!detail) { console.error(`no such member: ${memberId}`); process.exit(1); }
  await buildMemberPage(detail);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const mi = process.argv.indexOf('--member');
  const run = process.argv.includes('--landing') ? buildLanding()
    : process.argv.includes('--methodology') ? buildMethodology()
    : mi >= 0 && process.argv[mi + 1] ? buildOne(process.argv[mi + 1]) : buildAll();
  run.then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
}
