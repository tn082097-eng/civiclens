import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderEvidencePreview } from './evidence-preview.js';

const row = {
  theme: 'Topic', company: 'A & B', ticker: 'TEST', transaction: 'Spouse sale',
  amount: 'Reported range', tradeDate: '2024-02-28', voteDate: '2024-03-01',
  bill: 'Bill', title: 'Title', vote: 'Voted No', rollLabel: 'Roll call',
  label: 'Unclear', headline: 'Eligibility unknown', analysis: 'Possible cost',
  uncertainty: 'Coverage unknown', sourceName: 'Report',
  billText: 'https://example.org/text', companySource: 'https://example.org/report',
  disclosure: 'https://example.org/disclosure', billDetails: 'https://example.org/bill',
  rollCall: 'https://example.org/vote',
};
const input = {
  member: 'Member', profile: 'District', selection: 'Handpicked examples',
  through: 'March 2024', held: 1, loaded: 10, cards: [row],
};

test('keeps selection, contrary votes, coverage, uncertainty and five sources visible', () => {
  const html = renderEvidencePreview(input);
  for (const phrase of ['Handpicked examples', 'Voted No', '1 disclosure filing awaits',
    'A &amp; B', 'data-days="2"', 'Unclear', 'Coverage unknown']) {
    assert.ok(html.includes(phrase), phrase);
  }
  assert.equal(html.match(/<a href=/g)?.length, 5);
});

test('rejects unsupported labels, unsafe links, missing context and reversed dates', () => {
  for (const patch of [{ label: 'Guaranteed' }, { companySource: 'javascript:void(0)' },
    { uncertainty: ' ' }, { voteDate: '2024-02-27' }]) {
    assert.throws(() => renderEvidencePreview({ ...input, cards: [{ ...row, ...patch }] }));
  }
});
