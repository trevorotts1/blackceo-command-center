import {describe,it} from 'node:test';
import assert from 'node:assert/strict';
import {serviceCookieAllowed} from '../../src/lib/ad-to-text/service-actions';

describe('ad-to-text service gate — CF_Authorization cookie allowance', () => {
  it('allows a request with no cookie header (unchanged)', () => {
    assert.equal(serviceCookieAllowed(null), true);
  });
  it('allows Cloudflare Access CF_Authorization cookie only', () => {
    assert.equal(serviceCookieAllowed('CF_Authorization=abc.def'), true);
    assert.equal(serviceCookieAllowed('CF_Authorization=abc; CF_Authorization=def'), true);
  });
  it('rejects any other cookie name (tenant session, csrf, app session, suffix)', () => {
    assert.equal(serviceCookieAllowed('CF_Authorization=abc; mc_tenant_session=x'), false);
    assert.equal(serviceCookieAllowed('CF_Authorization=abc; mc_csrf_token=x'), false);
    assert.equal(serviceCookieAllowed('CF_AppSession=abc'), false);
    assert.equal(serviceCookieAllowed('CF_Authorization_extra=abc'), false);
    assert.equal(serviceCookieAllowed('__cf_bm=abc'), false);
  });
  it('rejects malformed or empty cookie headers', () => {
    assert.equal(serviceCookieAllowed(''), false);
    assert.equal(serviceCookieAllowed(';;;'), false);
  });
});
