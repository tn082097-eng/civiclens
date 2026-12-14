import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { peerLabel, profileNavigation } from './build.js';
import { MEMBER_SECTION_IDS } from './member-sections.js';
import { renderLanding, type PublishedManifest } from './landing.js';

const roster: PublishedManifest = JSON.parse(readFileSync(new URL('published-members.json', import.meta.url), 'utf8'));
const slugs = new Set(roster.members.map(m => m.slug));
test('directory links every approved profile in manifest order', () => {
  const directory = renderLanding(roster).match(/<nav[^>]*>([\s\S]*?)<\/nav>/)![1];
  assert.deepEqual([...directory.matchAll(/href="members\/([^"]+)\.html"/g)].map(m => m[1]), [...slugs]);
});
test('beta peer links stay in scope and preserve escaped names', () => {
  const id = roster.members[0].slug;
  assert.equal(peerLabel(id, 'A & B', slugs), `<a class="member" href="${id}.html">A &amp; B</a>`);
  assert.equal(peerLabel('outside', 'A & B', slugs), 'A &amp; B');
  assert.match(peerLabel('outside', 'A & B'), /href="outside.html"/);
});
test('profile jumps use registered sections', () => {
  const nav = profileNavigation();
  assert.match(nav, /href="#sec-trades"/);
  assert.match(nav, /href="\.\.\/methodology.html"/);
  for (const [,id] of nav.matchAll(/href="#([\w-]+)"/g)) assert.ok(MEMBER_SECTION_IDS.some(s => s === id), id);
});
