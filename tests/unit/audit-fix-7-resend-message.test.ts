/**
 * Audit fix 7 (2): Send it again never says Sent before the request is saved,
 * and then says it is on its way in honest words. The guest sees the saved
 * confirmation only when the route answered ok, which happens only after the
 * event file is on disk (src/lib/guest/events.ts).
 *
 * Runner: node --import tsx --test tests/unit/audit-fix-7-resend-message.test.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const CONNECT_SRC = path.join(process.cwd(), 'src', 'app', 'guest', 'connect', 'ConnectScreen.tsx');

function source(): string {
  return fs.readFileSync(CONNECT_SRC, 'utf8');
}

describe('Send it again confirmation waits for the saved request', () => {
  it('does not claim the link was sent', () => {
    const src = source();
    assert.equal(src.includes('Sent. Your private link is on its way.'), false);
    assert.equal(/\bSent\./.test(src), false);
  });

  it('says the request is on its way once the route answers ok', () => {
    const src = source();
    assert.ok(src.includes('Your request is on its way.'));
    assert.ok(src.includes("setPhase(res.ok && data?.ok === true ? 'resent' : 'resend-failed')"));
  });
});
