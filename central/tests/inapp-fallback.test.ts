import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { browser } from '../src/templates/browser';

const FACEBOOK_IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 '
  + '(KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/460.0.0.0;FBBV/12345;]';
const INSTAGRAM_IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 '
  + '(KHTML, like Gecko) Mobile/15E148 Instagram 320.0.0.23.105 (iPhone15,2; iOS 17_5)';
const SAFARI_IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 '
  + '(KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const ANDROID_CHROME = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const CONFIG = {
  prefix: 'BR7K', number: '+12025550123', message: 'Hello',
  visitScope: 'a'.repeat(48), endpoint: 'https://visits.example/api/ad-to-text/visits',
};

function mount(ua: string, { clipboard = null, selection = true, legacyCopy = null }: any = {}) {
  const fetched: any[] = [];
  const listeners: Record<string, Function[]> = {};
  const storage = new Map<string, string>();
  const state: { copied: string | null; execCommandCalls: string[] } = { copied: null, execCommandCalls: [] };

  let selected: any = null;
  const range = { el: null as any, selectNodeContents(el: any) { this.el = el; } };
  const selectionObject = selection ? {
    removeAllRanges() { selected = null; },
    addRange(value: any) { selected = value.el; },
    toString() { return selected ? selected.textContent : ''; },
  } : null;

  const textEl = {
    textContent: 'Hello', attrs: new Set<string>(),
    hasAttribute(name: string) { return this.attrs.has(name); },
    setAttribute(name: string) { this.attrs.add(name); },
    focus() {},
  };
  const linkEl = { href: '', dataset: {} as Record<string, string>, onclick: null as any };
  const copyEl = { hidden: true, onclick: null as any };
  const noteEl = {
    textContent: '', attrs: {} as Record<string, string>,
    setAttribute(name: string, value: string) { this.attrs[name] = value; },
  };
  const detailsEl = { open: false };

  const elements: Record<string, any> = {
    pre: textEl, '.ats-link': linkEl, button: copyEl, details: detailsEl,
    '[role="status"]': noteEl, '.ats-action': null,
  };
  const root = {
    isConnected: true, attrs: {} as Record<string, boolean>,
    toggleAttribute(name: string, force?: boolean) {
      if (force === undefined) force = !this.attrs[name];
      this.attrs[name] = !!force;
    },
    hasAttribute(name: string) { return this.attrs[name] === true; },
    querySelector(selector: string) {
      return Object.hasOwn(elements, selector) ? elements[selector] : null;
    },
    querySelectorAll() { return []; },
  };
  const window = {
    location: { href: 'https://page.example/offer' },
    sessionStorage: {
      getItem(key: string) { return storage.has(key) ? storage.get(key) : null; },
      setItem(key: string, value: string) { storage.set(key, value); },
    },
    matchMedia() { return { matches: false, addEventListener() {} }; },
    addEventListener(type: string, handler: Function) { (listeners[type] ??= []).push(handler); },
    getSelection() { return selectionObject; },
    innerHeight: 800,
  };
  const navigator = { userAgent: ua, platform: 'iPhone', maxTouchPoints: 5, clipboard };
  const document = {
    createRange() { return range; },
    execCommand(command: string) {
      state.execCommandCalls.push(command);
      if (command !== 'copy' || !legacyCopy) return false;
      const text = selectionObject ? selectionObject.toString() : '';
      if (!text) return false;
      state.copied = text;
      return legacyCopy(text) !== false;
    },
  };
  let fill = 0;
  const crypto = {
    getRandomValues(bytes: Uint8Array) {
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = (fill += 7) & 255;
      return bytes;
    },
  };
  const context = {
    window, navigator, document, crypto, URL, root, config: CONFIG,
    fetch(url: string, options: any) {
      fetched.push({ url, options, body: JSON.parse(options.body) });
      return Promise.resolve({ ok: true });
    },
  };
  const run = runInNewContext('(function(root, config){' + browser + '})', context);
  run(root, CONFIG);
  return { state, linkEl, copyEl, noteEl, detailsEl, textEl, fetched, listeners };
}

for (const [name, ua] of [['Facebook', FACEBOOK_IOS], ['Instagram', INSTAGRAM_IOS]]) {
  test(name + ' in-app browser opens the manual copy fallback and copies without sending', async () => {
    const mounted = mount(ua, { selection: true, legacyCopy: () => true });
    assert.equal(mounted.detailsEl.open, true);
    assert.equal(mounted.copyEl.hidden, false);
    assert.match(mounted.noteEl.textContent, /Copy text/i);
    assert.match(mounted.noteEl.textContent, /\+12025550123/);
    assert.match(mounted.linkEl.href, /^sms:\+12025550123&body=/);

    await mounted.copyEl.onclick();
    assert.equal(mounted.state.copied, mounted.textEl.textContent);
    assert.match(mounted.state.copied || '', /Hello\nHere's my priority code: BR7K-[ABCDU]-[A-HJ-NP-Z2-9]{10}$/);
    assert.match(mounted.noteEl.textContent, /Copied/);
    assert.deepEqual(mounted.fetched.map(call => call.body.kind), ['view']);

    mounted.linkEl.onclick();
    assert.deepEqual(mounted.fetched.map(call => call.body.kind), ['view', 'tap']);
    for (const handler of mounted.listeners.pageshow || []) handler({ persisted: true });
    assert.equal(mounted.detailsEl.open, true);
    assert.deepEqual(mounted.fetched.map(call => call.body.kind), ['view', 'tap']);
  });

  test(name + ' in-app browser keeps selection instructions when legacy copy is unavailable', async () => {
    const mounted = mount(ua, { selection: false, legacyCopy: null });
    assert.equal(mounted.detailsEl.open, true);
    await mounted.copyEl.onclick();
    assert.match(mounted.noteEl.textContent, /Press and hold/);
    assert.match(mounted.linkEl.href, /^sms:\+12025550123&body=/);
    assert.deepEqual(mounted.fetched.map(call => call.body.kind), ['view']);
  });
}

test('in-app Copy text falls back to execCommand when the Clipboard API rejects', async () => {
  const mounted = mount(FACEBOOK_IOS, {
    selection: true, legacyCopy: () => true,
    clipboard: { writeText: async () => { throw new Error('denied'); } },
  });
  await mounted.copyEl.onclick();
  assert.equal(mounted.state.copied, mounted.textEl.textContent);
  assert.match(mounted.noteEl.textContent, /Copied/);
});

test('in-app legacy copy failure keeps selection instructions', async () => {
  const mounted = mount(INSTAGRAM_IOS, { selection: true, legacyCopy: () => false });
  await mounted.copyEl.onclick();
  assert.deepEqual(mounted.state.execCommandCalls, ['copy']);
  assert.match(mounted.noteEl.textContent, /Text selected/);
});

test('ordinary Safari and Android Chrome keep the collapsed mobile layout and Clipboard API', async () => {
  for (const [ua, href] of [
    [SAFARI_IOS, /^sms:\+12025550123&body=/],
    [ANDROID_CHROME, /^sms:\+12025550123\?body=/],
  ] as const) {
    let written = null;
    const mounted = mount(ua, { clipboard: { writeText: async (value: string) => { written = value; } } });
    assert.equal(mounted.detailsEl.open, false);
    assert.equal(mounted.noteEl.textContent, '');
    assert.match(mounted.linkEl.href, href);
    mounted.linkEl.onclick();
    assert.equal(mounted.detailsEl.open, false);
    assert.deepEqual(mounted.fetched.map(call => call.body.kind), ['view', 'tap']);
    await mounted.copyEl.onclick();
    assert.equal(written, mounted.textEl.textContent);
    assert.equal(mounted.state.execCommandCalls.length, 0);
  }
});
