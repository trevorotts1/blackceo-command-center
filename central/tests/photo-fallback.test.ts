import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { browser } from '../src/templates/browser';
import { preview, publishedSection } from '../src/templates/hero';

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
