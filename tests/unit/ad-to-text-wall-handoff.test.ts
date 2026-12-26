/**
 * PR #1114 wall-on same-origin handoff — security/correctness invariants.
 *
 * These are source-level regression guards for the three-file fix:
 *  - central/src/app/api/enter/route.ts     (Origin pin + non-granting GET + atomic redeem)
 *  - central/src/app/ad-to-text/enter/page.tsx (fragment grant -> same-origin POST, client-side)
 *  - src/app/ad-to-text/page.tsx             (top-level GET handoff, endpoint origin pinned)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const route = read('central/src/app/api/enter/route.ts');
const handoffPage = read('central/src/app/ad-to-text/enter/page.tsx');
const ccPage = read('src/app/ad-to-text/page.tsx');

test('enter route POST pins Origin to ATS_ORIGIN (same-origin handoff only)', () => {
  assert.match(route, /new URL\(req\.url\)\.origin===origin\(\)/);
  assert.match(route, /req\.headers\.get\('origin'\)===origin\(\)/);
  assert.match(route, /application\/x-www-form-urlencoded/);
  assert.match(route, /check\(hex\(code\)\)/);
});

test('enter route GET is a non-granting 405 with Allow: POST', () => {
  assert.match(route, /export async function GET\(\)\{/);
  assert.match(route, /status:405/);
  assert.match(route, /'Allow':'POST'/);
  assert.match(route, /Go back to your Command Center and open it again\./);
  const getBody = route.slice(route.indexOf('export async function GET'), route.indexOf('export async function POST'));
  assert.doesNotMatch(getBody, /db\(|DELETE|INSERT|\.cookies\.set|launches|sessions/);
});

test('redemption is still a single atomic DELETE guarded by active/epoch/expiry', () => {
  assert.match(route, /DELETE FROM launches l USING installations i WHERE l\.code_hash=\$1 AND l\.installation=i\.id AND i\.active AND l\.epoch=i\.epoch AND l\.expires>now\(\) RETURNING l\.\*/);
  assert.match(route, /check\(row\)/);
  // the old installation-scope origin predicate was commandOrigin-based and cannot
  // survive the ATS_ORIGIN Origin pin; it must not come back without a re-review.
  assert.doesNotMatch(route, /scope->>'origin'/);
});

test('handoff page is a client component: fragment -> regex -> same-origin POST', () => {
  assert.match(handoffPage, /^'use client'/);
  assert.match(handoffPage, /useEffect/);
  assert.match(handoffPage, /useState/);
  assert.match(handoffPage, /window\.location\.hash/);
  assert.match(handoffPage, /window\.history\.replaceState\(null,'',window\.location\.pathname\+window\.location\.search\)/);
  assert.match(handoffPage, /\/\^\[a-f0-9\]\{64\}\$\/\.test\(grant\)/);
  assert.match(handoffPage, /form\.action='\/api\/enter'/);
  assert.match(handoffPage, /input\.name='code'/);
  assert.match(handoffPage, /input\.value=grant/);
  assert.match(handoffPage, /form\.submit\(\)/);
  // no HTML interpolation of the URL fragment (XSS guard)
  assert.doesNotMatch(handoffPage, /dangerouslySetInnerHTML|innerHTML/);
});

test('CC launcher hands off by top-level GET to the pinned endpoint origin only', () => {
  assert.match(ccPage, /const handoff=new URL\('\/ad-to-text\/enter',dst\)/);
  assert.match(ccPage, /if\(handoff\.origin!==dst\.origin\)throw new Error\(\)/);
  assert.match(ccPage, /location\.replace\(handoff\.href\+'#grant='\+code\)/);
  assert.doesNotMatch(ccPage, /form\.action=dst\.href/);
  assert.doesNotMatch(ccPage, /form\.submit\(\)/);
});

test('handoff URL keeps the endpoint origin and replaces the path', () => {
  const dst = new URL('https://blackceo-ad-to-text-pilot.vercel.app/api/enter');
  const handoff = new URL('/ad-to-text/enter', dst);
  assert.equal(handoff.origin, dst.origin);
  assert.equal(handoff.pathname, '/ad-to-text/enter');
  assert.equal(handoff.href + '#grant=' + 'a'.repeat(64), handoff.origin + '/ad-to-text/enter#grant=' + 'a'.repeat(64));
});
