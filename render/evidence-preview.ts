// Local review only. See docs/evidence-preview.md for the input and selection rules.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { esc } from './build.js';
import { tradeViewsWithCoverage } from './held-filings.js';

const text = z.string().trim().min(1);
const source = z.string().url().startsWith('https://');
const date = z.string().date();
const card = z.object({
  theme: text, company: text, ticker: text, transaction: text, amount: text, tradeDate: date,
  voteDate: date, bill: text, title: text, vote: text, rollLabel: text,
  label: z.enum(['Potential benefit', 'Potential disadvantage', 'Mixed', 'Unclear', 'No identifiable impact']),
  headline: text, analysis: text, uncertainty: text, sourceName: text,
  billText: source, companySource: source, disclosure: source, billDetails: source, rollCall: source,
}).refine(row => row.tradeDate < row.voteDate, 'Trade must predate the vote');

const preview = z.object({
  member: text, profile: text, selection: text, through: text,
  held: z.number().int().nonnegative(), loaded: z.number().int().positive(),
  cards: z.array(card).nonempty(),
});

const format = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

function link(url: string, label: string) {
  return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)} ↗</a>`;
}

function renderCard(row: z.infer<typeof card>) {
  const days = (Date.parse(row.voteDate) - Date.parse(row.tradeDate)) / 86400000;
  return `<article data-days="${days}" data-date="${esc(row.voteDate)}">
    <header><strong>${esc(row.theme)}</strong><span>${esc(row.bill)}</span></header>
    <div class="pair">
      <section>
        <time>${format.format(Date.parse(row.tradeDate))}</time>
        <h3>${esc(row.company)} <small>${esc(row.ticker)}</small></h3>
        <div>${esc(row.transaction)}</div><b>${esc(row.amount)}</b>
      </section>
      <div class="gap"><strong>${days}</strong> day${days === 1 ? '' : 's'} later</div>
      <section>
        <time>${format.format(Date.parse(row.voteDate))}</time>
        <h3>${esc(row.title)}</h3>${esc(row.vote)}
      </section>
    </div>
    <div class="impact">
      <h4>${esc(row.label)} — ${esc(row.headline)}</h4>
      <p>${esc(row.analysis)}</p>
      <p><strong>What’s uncertain</strong> &nbsp; ${esc(row.uncertainty)}</p>
      <div>${link(row.billText, 'House-passed text')}${link(row.companySource, row.sourceName)}</div>
    </div>
    <footer>${link(row.disclosure, 'Disclosure PDF')}
      <div>${link(row.billDetails, 'Bill details')}${link(row.rollCall, row.rollLabel)}</div>
    </footer>
  </article>`;
}

export function renderEvidencePreview(input: unknown): string {
  const data = preview.parse(input);
  const css = readFileSync(new URL('./evidence-preview.css', import.meta.url), 'utf8');
  const coverage = tradeViewsWithCoverage(data.held, data.loaded, '');
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(data.member)} | CivicLens private preview</title>
<style>${css}</style>
<nav><div><b>CivicLens</b>Private preview</div></nav>
<main>
  <h1>${esc(data.member)}</h1><div class="sub">${esc(data.profile)}</div>
  ${coverage ? '<aside>' + coverage + '</aside>' : ''}
  <div class="tools"><h2>Trades before House votes</h2>
    <label>Sort by <select id="order"><option value="date">Latest vote</option>
    <option value="gap">Shortest gap</option></select></label>
  </div>
  <p>${esc(data.selection)}</p>
  <p>Each assessment concerns the company if the House bill became law as written.
  Timing alone cannot establish motive or personal gain.</p>
  <div id="records">${data.cards.map(renderCard).join('\n')}</div>
  <p>Records through ${esc(data.through)}. Amounts are the ranges reported in House disclosures.</p>
</main>
<script>
const records = document.querySelector('#records');
const order = document.querySelector('#order');
function sortCards() {
  const cards = Array.from(records.children);
  cards.sort((a, b) => order.value === 'gap'
    ? a.dataset.days - b.dataset.days
    : b.dataset.date.localeCompare(a.dataset.date));
  records.append(...cards);
}
order.addEventListener('change', sortCards);
sortCards();
</script></html>`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(renderEvidencePreview(JSON.parse(readFileSync(0, 'utf8'))));
}
