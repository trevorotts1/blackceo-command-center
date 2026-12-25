import test from 'node:test';
import assert from 'node:assert/strict';
import {serviceCookieAllowed} from '../../src/lib/ad-to-text/service-actions';

test('serviceCookieAllowed allows only absent or exact CF_Authorization cookies',()=>{
 assert.equal(serviceCookieAllowed(null),true);
 assert.equal(serviceCookieAllowed('CF_Authorization=abc'),true);
 assert.equal(serviceCookieAllowed('CF_Authorization=a; CF_Authorization=b'),true);
 assert.equal(serviceCookieAllowed('CF_Authorization=a; mc_tenant_session=b'),false);
 assert.equal(serviceCookieAllowed('CF_Authorization=a; CF_AppSession=b'),false);
 assert.equal(serviceCookieAllowed('CF_AuthorizationX=abc'),false);
 assert.equal(serviceCookieAllowed('cf_authorization=abc'),false);
 assert.equal(serviceCookieAllowed(''),false);
 assert.equal(serviceCookieAllowed(';;;'),false);
});
