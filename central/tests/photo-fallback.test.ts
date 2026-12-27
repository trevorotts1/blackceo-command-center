import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { browser } from '../src/templates/browser';
import { preview, publishedSection } from '../src/templates/hero';
import { render } from '../src/lib/render';

for (const style of ['3', '6', '7']) {
  test('approved image failure in design ' + style, () => {
    const answers = { style, founder: 'A & B', offer: '<sample>', draft: 'Hello', facts: 'One' };
    const live = publishedSection('Example', answers, 'https://example.invalid/photo', '');
    const gallery = preview(style, 'Example', answers, '/photo', true);
    for (const html of [live, gallery]) {
      assert.match(html, /<img [^>]*data-photo /);
      assert.equal(html.includes('data-photo-fallback hidden'), style !== '6');
      assert.match(html, /class="ats-link"/);
      assert.doesNotMatch(html, /<sample>|onerror=/);
    }
    // Execute only the static published helper. No SMS, analytics or network.
    for (const failedAlready of [true, false]) {
      const sibling = { hidden: true, hasAttribute: (k: string) => k === 'data-photo-fallback' && style !== '6' };
      const image = Object.assign(new EventTarget(), {
        complete: failedAlready, naturalWidth: 0, hidden: false, nextElementSibling: sibling,
      });
      const root = {
        isConnected: true, toggleAttribute() {}, querySelector: () => null,
        querySelectorAll: (q: string) => q === 'img[data-photo]' ? [image] : [],
      };
      const window = { location: { href: 'https://example.invalid/' },
        matchMedia: () => ({ matches: true }), addEventListener() {} };
      runInNewContext('(function(root){' + browser + '})(root)', { root, window, URL });
      if (!failedAlready) {
        assert.equal(image.hidden, false);
        image.dispatchEvent(new Event('error'));
      }
      assert.equal(image.hidden, true);
      assert.equal(sibling.hidden, style === '6');
    }
  });
}

test('style 8 published quotes require confirmed permission while preview still renders', async () => {
  const answers = {
    style: '8', founder: 'A & B', offer: '<sample>', draft: 'Hello', facts: 'One',
    quote: 'Clear quote', attribution: 'Approved client',
  };
  const gallery = preview('8', 'Example', answers, '', true);
  assert.match(gallery, /Clear quote/);
  assert.match(gallery, /Approved client/);
  assert.match(gallery, /<button type="button" class="ats-link"/);
  for (const bad of [answers, { ...answers, quoteRights: '' }, { ...answers, quoteRights: 'pending' }]) {
    assert.throws(() => publishedSection('Example', bad, '', '+12025550123'),
      /Missing attributed quote or publication permission/);
  }
  const live = publishedSection('Example', { ...answers, quoteRights: 'confirmed' }, '', '+12025550123');
  assert.match(live, /Clear quote/);
  assert.match(live, /href="sms:\+12025550123"/);
  const job = {
    prefix: 'ABCD', number: '+12025550123', visitScope: 'a'.repeat(48),
    publicBase: 'https://visits.example/api/ad-to-text', revision: 1, companyName: 'Example',
    answers: { ...answers, domain: 'page.example', path: '/offer' },
  };
  await assert.rejects(render(job, ''), /Missing attributed quote or publication permission/);
  const rendered = await render({ ...job, answers: { ...job.answers, quoteRights: 'confirmed' } }, '');
  assert.match(rendered, /Clear quote/);
  assert.match(rendered, /href="sms:\+12025550123"/);
});
