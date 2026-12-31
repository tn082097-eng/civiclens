// The durable ledger groups one or more Clerk filing links in the fourth column.
// Count distinct filing IDs across all open rows, including production-gate rejections.
export function heldFilingCount(ledger: string, bioguide: string | null): number {
  if (!bioguide) return 0;
  const open = ledger.split(/^## Open holds[ \t]*\r?$/m)[1]?.split(/^## /m)[0];
  if (!open) throw new Error('Missing Open holds section in the PFD formatting ledger');

  const filings = new Set<string>();
  for (const line of open.split('\n')) {
    const [, , memberId, , source] = line.split('|');
    if (memberId?.trim() !== bioguide) continue;
    const links = Array.from((source ?? '').matchAll(/\/([0-9]+)\.pdf\)/gi));
    if (!links.length) throw new Error(`Missing filing IDs for ${bioguide} in the PFD formatting ledger`);
    for (const link of links) filings.add(link[1]);
  }
  return filings.size;
}

export function tradeViewsWithCoverage(held: number, loaded: number, tradeViews: string): string {
  if (!held) return tradeViews;
  const subject = held === 1 ? '1 disclosure filing awaits' : `${held} disclosure filings await`;
  const count = loaded.toLocaleString('en-US');
  const notice = `<p class="lede">${subject} review. The transaction count (${count}) includes only loaded filings.</p>`;
  return loaded === 0 ? notice : notice + tradeViews;
}
