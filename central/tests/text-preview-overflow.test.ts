import assert from 'node:assert/strict';
import test from 'node:test';
import { render } from '../src/lib/render';
import { preview } from '../src/templates/hero';

test('style 5 bounds the speech bubble without shortening the message', async () => {
  // Short in characters, but taller than a small phone when pre-wrapped.
  const draft = Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ').join('\n');
  const answers = {
    style: '5', founder: 'Casey', facts: 'Ask for details.', offer: 'A free review',
    draft, domain: 'mobile.invalid', path: '/test',
  };
  const live = await render({
    visitScope: '7'.repeat(48), prefix: 'TEST', number: '+12025550123', revision: 1,
    publicBase: 'https://events.invalid/api/ad-to-text', companyName: 'Example', answers,
  }, '');
  const phone = preview('5', 'Example', answers, '', true);
  for (const html of [live, phone, preview('5', 'Example', answers, '', false)]) {
    assert.ok(html.includes(`<div class="ats-bubble"><span>${draft}</span></div>`));
    const rule = html.match(/\.ats-bubble\s*>\s*span\s*\{([^}]+)\}/)?.[1] ?? '';
    assert.match(rule, /-webkit-line-clamp:\s*4\b/);
    assert.match(rule, /max-height:\s*5\.4em\b/);
    assert.match(rule, /overflow:\s*hidden\b/);
    assert.equal(html.match(/class="ats-link"/g)?.length, 1);
  }
  for (const html of [live, phone]) assert.ok(html.includes(`<pre>${draft}</pre>`));
  assert.ok(live.includes(`"message":${JSON.stringify(draft)}`));
  assert.doesNotMatch(phone, /href="sms:|<script/);
});
