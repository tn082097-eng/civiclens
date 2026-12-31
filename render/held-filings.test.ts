import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { heldFilingCount, tradeViewsWithCoverage } from './held-filings.js';

const ledger = `## Open holds
| Member | Bioguide | Chamber | Filing / source | State |
| First | A000001 | House | 2 PTRs: [11](/11.pdf); [12](/12.pdf) | held |
| First | A000001 | House | [DocID 11](/11.pdf) | held |
| First | A000001 | House | [DocID 13](/13.pdf) | rejected |
| Other | A000002 | House | [14](/14.pdf) | held |

## Cleared holds
| Former | A000003 | House | [15](/15.pdf) | cleared |`;

test('counts distinct open filings for the selected Bioguide only', () => {
  assert.equal(heldFilingCount(ledger, 'A000001'), 3);
  assert.equal(heldFilingCount(ledger, 'A000002'), 1);
  assert.equal(heldFilingCount(ledger, 'A000003'), 0);
  assert.throws(() => heldFilingCount(ledger.replace('[14](/14.pdf)', 'unknown range'), 'A000002'));
});

test('replaces the empty trade views while a filing awaits review', () => {
  assert.equal(tradeViewsWithCoverage(1, 0, 'No trades on record in this snapshot.'),
    '<p class="lede">1 disclosure filing awaits review. The transaction count (0) includes only loaded filings.</p>');
});

test('keeps the trade table alongside the full loaded count', () => {
  const table = '<table><tbody><tr><td>Recent trade</td></tr></tbody></table>';
  assert.equal(tradeViewsWithCoverage(2, 1443, table),
    '<p class="lede">2 disclosure filings await review. The transaction count (1,443) includes only loaded filings.</p>' + table);
});

test('preserves both trade views when there are no holds', () => {
  assert.equal(tradeViewsWithCoverage(0, 0, 'empty state'), 'empty state');
  assert.equal(tradeViewsWithCoverage(0, 43, 'trade table'), 'trade table');
});
