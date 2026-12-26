import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React from 'react';
import { createRoot } from 'react-dom/client';
import HandoffPage from '../../central/src/app/ad-to-text/enter/page';

// Automated coverage for PR #1114's new central handoff page
// (central/src/app/ad-to-text/enter/page.tsx). It is a client component: on
// mount it strips the URL fragment, validates a 64-hex grant, builds a fixed
// same-origin form to /api/enter with the hidden code input and submits it.
// Invalid/missing grants show the plain "Go back..." message and never POST.

const ORIGIN = 'https://pilot.example.test';
const GRANT = 'a'.repeat(64);

async function mount(url: string) {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', { url, pretendToBeVisual: true });
  const { window } = dom;
  Object.assign(globalThis, {
    React, window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true,
    // react-dom reads navigator on load; Node 20 has none.
  });
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true });
  const submitted: HTMLFormElement[] = [];
  (window.HTMLFormElement.prototype as any).submit = function (this: HTMLFormElement) { submitted.push(this); };
  const root = createRoot(window.document.getElementById('root')!);
  await React.act(async () => { root.render(React.createElement(HandoffPage)); });
  await React.act(async () => { await new Promise((r) => setTimeout(r, 60)); });
  const text = window.document.body.textContent || '';
  const result = { window, text, submitted, cleanup: async () => { await React.act(async () => { root.unmount(); }); dom.window.close(); } };
  return result;
}

test('valid #grant: strips hash, posts same-origin form to /api/enter with the code, no other URL', async () => {
  const m = await mount(ORIGIN + '/ad-to-text/enter#grant=' + GRANT);
  try {
    assert.equal(m.window.location.hash, '', 'fragment stripped from the address bar');
    assert.equal(m.submitted.length, 1, 'exactly one form submitted');
    const form = m.submitted[0]!;
    assert.equal(form.method, 'post');
    assert.equal(form.getAttribute('action'), '/api/enter');
    assert.ok(form.action.startsWith(ORIGIN + '/api/enter'), 'absolute action is same-origin');
    const fields = [...form.querySelectorAll('input')];
    assert.equal(fields.length, 1);
    assert.equal(fields[0]!.type, 'hidden');
    assert.equal(fields[0]!.name, 'code');
    assert.equal(fields[0]!.value, GRANT);
    assert.match(m.text, /Opening your private workspace/);
  } finally { await m.cleanup(); }
});

test('missing grant: shows the plain Go back message and never submits', async () => {
  const m = await mount(ORIGIN + '/ad-to-text/enter');
  try {
    assert.equal(m.submitted.length, 0);
    assert.match(m.text, /Go back to your Command Center and open it again\./);
    assert.doesNotMatch(m.text, /Opening your private workspace/);
  } finally { await m.cleanup(); }
});

test('malformed grant (short / non-hex / uppercase): same safe message and no submission', async () => {
  for (const bad of ['abc', 'A'.repeat(64), 'g'.repeat(64), GRANT + 'ff']) {
    const m = await mount(ORIGIN + '/ad-to-text/enter#grant=' + bad);
    try {
      assert.equal(m.submitted.length, 0, bad);
      assert.match(m.text, /Go back to your Command Center and open it again\./, bad);
      assert.equal(m.window.location.hash, '', bad + ': fragment stripped');
    } finally { await m.cleanup(); }
  }
});

test('grant is read only from the fragment: a query-string grant does not submit it', async () => {
  const m = await mount(ORIGIN + '/ad-to-text/enter?grant=' + GRANT);
  try {
    assert.equal(m.submitted.length, 0);
    assert.match(m.text, /Go back to your Command Center and open it again\./);
  } finally { await m.cleanup(); }
});
