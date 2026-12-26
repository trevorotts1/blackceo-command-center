#!/usr/bin/env python3
"""Synthetic tests for SWARM-1415 item 2: observation refresh from an authoritative decision.

No database, no live access, no private production key: ephemeral Ed25519 keys are
generated in-process for synthetic fixtures only.
"""
from __future__ import annotations

import base64
import copy
import hashlib
import json
import os
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

import owner_only_pilot_observation_decision as od
import owner_only_pilot_store_operator as sop

GOOD_PREFLIGHT = ('ats_owner_only_operator_login', False, False, False, False, False,
                  ['ats_owner_only_operator'], True, False,
                  True, True, False, False, True, True, True, False, False, False, True, False,
                  True, True, False)

NOW = 1798312000.0  # synthetic fixed time
INST = 'inst-owner-only-synthetic'
EPOCH = 7
REL = 'a' * 64


def _iso(epoch):
    return datetime.fromtimestamp(epoch, tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def _keypair(seed=b'synthetic test key'):
    priv = Ed25519PrivateKey.from_private_bytes(hashlib.sha256(seed).digest())
    pub = priv.public_key()
    pem = pub.public_bytes(serialization.Encoding.PEM,
                           serialization.PublicFormat.SubjectPublicKeyInfo).decode()
    der = pub.public_bytes(serialization.Encoding.DER,
                           serialization.PublicFormat.SubjectPublicKeyInfo)
    return priv, pem, hashlib.sha256(der).hexdigest()


OP_PRIV, OP_PUB, OP_KID = _keypair(b'synthetic operator key')
AUTH_PRIV, AUTH_PUB, AUTH_KID = _keypair(b'synthetic authority key')


def signed_state(issued=None, expires=None):
    issued = NOW - 600 if issued is None else issued
    expires = NOW + 600 if expires is None else expires
    base = {'schema': 'ats.owner-only-pilot-media-runtime-state.v1',
            'authorization': {'issuedAt': _iso(issued), 'expiresAt': _iso(expires),
                              'scope': {'installationId': INST, 'installationEpoch': EPOCH,
                                        'activeReleaseDigest': REL},
                              'issuanceId': 'b' * 64},
            'note': 'synthetic'}
    sig = OP_PRIV.sign(od.canonical_bytes(base))
    full = dict(base)
    full['operatorSignature'] = {'algorithm': 'Ed25519', 'keyId': OP_KID,
                                'signature': base64.b64encode(sig).decode()}
    raw = json.dumps(full, ensure_ascii=False, separators=(',', ':')).encode()
    return raw, od.state_digests(raw), issued, expires


def make_decision(state_sha, checked=None, expires=None, revoked=False, **over):
    checked = NOW - 30 if checked is None else checked
    expires = NOW + 270 if expires is None else expires
    doc = {'schema': od.SCHEMA, 'installationId': INST, 'installationEpoch': EPOCH,
           'activeReleaseDigest': REL, 'stateSha256': state_sha, 'revoked': revoked,
           'checkedAt': _iso(checked), 'expiresAt': _iso(expires),
           'issuanceId': 'b' * 64}
    doc.update(over)
    sig = AUTH_PRIV.sign(od.canonical_bytes(doc))
    doc['decisionSignature'] = {'algorithm': 'Ed25519', 'keyId': AUTH_KID,
                                'signature': base64.b64encode(sig).decode()}
    return doc


class FakeCursor:
    def __init__(self, db):
        self.db = db
        self.rows = []

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def execute(self, sql, params=None):
        self.db.log.append((sql, params))
        if sql == sop.ROLE_PREFLIGHT_SQL:
            self.rows = [GOOD_PREFLIGHT]
        elif sql == od.LOCK_SQL:
            self.rows = [(INST, EPOCH, REL, True)] if self.db.inst else []
        elif sql == od.CURRENT_SQL:
            self.rows = [self.db.current] if self.db.current is not None else []
        elif sql == od.INSERT_DECISION_SQL:
            self.rows = [(params[0],)] if not self.db.duplicate else []
        elif sql == od.UPDATE_OBS_SQL:
            self.rows = [(INST,)] if self.db.update_ok else []
        else:
            self.rows = []
        self.db.executed.append(sql)

    def fetchone(self):
        return self.rows.pop(0) if self.rows else None


class FakeConn:
    def __init__(self, inst=True, current_target=None, duplicate=False, update_ok=True):
        self.inst = inst
        self.current = current_target
        self.duplicate = duplicate
        self.update_ok = update_ok
        self.log = []
        self.executed = []
        self.committed = False
        self.rolled = False

    def cursor(self):
        return FakeCursor(self)

    def commit(self):
        self.committed = True

    def rollback(self):
        self.rolled = True

    def close(self):
        pass


def current_tuple(state_bytes, revoked=False, expires=None):
    sha, fsha = od.state_digests(state_bytes)
    st = json.loads(state_bytes)
    return (EPOCH, REL, sha, revoked, NOW - 30, NOW + 270, sha, fsha, state_bytes,
            st['authorization']['expiresAt'], st['authorization']['issuedAt'], OP_KID,
            EPOCH, REL)


class ObservationDecisionTests(unittest.TestCase):
    def setUp(self):
        self.env = mock.patch.dict(os.environ, {'OWNER_ONLY_PILOT_OPERATOR_ENABLED': '1'})
        self.env.start()
        self.raw, (self.sha, self.fsha), _, _ = signed_state()
        self.current = current_tuple(self.raw)
        self.decision = make_decision(self.sha)
        self.dec_bytes = json.dumps(self.decision).encode()

    def tearDown(self):
        self.env.stop()

    def call(self, conn=None, now=NOW, decision=None):
        c = conn or FakeConn(current_target=self.current)
        out = od.refresh_from_decision(conn=c, now_epoch=now,
                                       authority_public_key_pem=AUTH_PUB,
                                       operator_public_key_pem=OP_PUB,
                                       decision_bytes=(decision or self.dec_bytes))
        return c, out

    def test_happy_path_consumes_decision_once_and_sets_fresh_window(self):
        c, out = self.call()
        self.assertTrue(c.committed)
        self.assertTrue(out['ok'])
        self.assertEqual(out['stateSha256'], self.sha)
        self.assertEqual(out['decisionSha256'], od.decision_sha256(self.decision))
        self.assertEqual(out['freshUntil'], min(NOW + 300, NOW + 270))
        self.assertEqual(c.executed[-2:], [od.INSERT_DECISION_SQL, od.UPDATE_OBS_SQL])
        upd = c.log[-1][1]
        self.assertEqual(upd[0], NOW); self.assertEqual(upd[1], NOW + 270)

    def test_replay_of_same_decision_is_refused(self):
        c = FakeConn(current_target=self.current, duplicate=True)
        with self.assertRaises(od.DecisionError) as e:
            self.call(conn=c)
        self.assertIn('already consumed', str(e.exception))
        self.assertTrue(c.rolled); self.assertFalse(c.committed)

    def test_stale_decision_is_refused(self):
        d = make_decision(self.sha, checked=NOW - 400, expires=NOW - 100)
        with self.assertRaises(od.DecisionError) as e:
            self.call(decision=json.dumps(d).encode())
        self.assertIn('stale', str(e.exception))

    def test_decision_window_longer_than_300s_is_refused(self):
        d = make_decision(self.sha, expires=NOW + 301)
        with self.assertRaises(od.DecisionError) as e:
            self.call(decision=json.dumps(d).encode())
        self.assertIn('window', str(e.exception))

    def test_unknown_authority_key_is_refused(self):
        _, other_pub, _ = _keypair(b'other authority')
        c = FakeConn(current_target=self.current)
        with self.assertRaises(od.DecisionError) as e:
            od.refresh_from_decision(conn=c, now_epoch=NOW, authority_public_key_pem=other_pub,
                                     operator_public_key_pem=OP_PUB, decision_bytes=self.dec_bytes)
        self.assertIn('keyId mismatch', str(e.exception))

    def test_tampered_decision_signature_fails(self):
        d = copy.deepcopy(self.decision); d['installationEpoch'] = 8
        with self.assertRaises(od.DecisionError) as e:
            self.call(decision=json.dumps(d).encode())
        self.assertIn('does not verify', str(e.exception))

    def test_unknown_state_digest_is_refused(self):
        d = make_decision('c' * 64)
        with self.assertRaises(od.DecisionError) as e:
            self.call(decision=json.dumps(d).encode())
        self.assertIn('stateSha256 differs', str(e.exception))

    def test_wrong_epoch_release_is_refused_before_locking(self):
        d = make_decision(self.sha, installationEpoch=8)
        with self.assertRaises(od.DecisionError) as e:
            self.call(decision=json.dumps(d).encode())
        self.assertIn('differs from locked installation', str(e.exception))

    def test_revoked_observation_cannot_be_refreshed(self):
        c = FakeConn(current_target=current_tuple(self.raw, revoked=True))
        with self.assertRaises(od.DecisionError) as e:
            self.call(conn=c)
        self.assertIn('revoked', str(e.exception))
        self.assertTrue(c.rolled)

    def test_revoked_decision_cannot_refresh(self):
        d = make_decision(self.sha, revoked=True)
        with self.assertRaises(od.DecisionError) as e:
            self.call(decision=json.dumps(d).encode())
        self.assertIn('revoked decision', str(e.exception))

    def test_no_decision_is_no_self_restamp(self):
        c = FakeConn(current_target=self.current)
        with self.assertRaises(od.DecisionError):
            od.refresh_from_decision(conn=c, now_epoch=NOW, authority_public_key_pem=AUTH_PUB,
                                     operator_public_key_pem=OP_PUB, decision_bytes=None)
        self.assertFalse(c.committed)

    def test_expired_state_authorization_is_refused(self):
        raw, (sha, _), _, _ = signed_state(issued=NOW - 700, expires=NOW - 1)
        c = FakeConn(current_target=current_tuple(raw))
        with self.assertRaises(od.DecisionError) as e:
            self.call(conn=c, decision=json.dumps(make_decision(sha)).encode())
        self.assertIn('authorization', str(e.exception))

    def test_unknown_extra_decision_field_is_refused(self):
        d = make_decision(self.sha, extra='x')
        with self.assertRaises(od.DecisionError) as e:
            self.call(decision=json.dumps(d).encode())
        self.assertIn('unknown fields', str(e.exception))

    def test_off_by_default(self):
        with mock.patch.dict(os.environ, {'OWNER_ONLY_PILOT_OPERATOR_ENABLED': '0'}):
            with self.assertRaises(od.DecisionError) as e:
                self.call()
        self.assertIn('off by default', str(e.exception))

    def test_empty_grant_or_failed_update_rolls_back(self):
        c = FakeConn(current_target=self.current, update_ok=False)
        with self.assertRaises(od.DecisionError):
            self.call(conn=c)
        self.assertTrue(c.rolled); self.assertFalse(c.committed)

    def test_decision_issuanceId_must_match_state_authorization(self):
        d = make_decision(self.sha, issuanceId='c' * 64)
        with self.assertRaises(od.DecisionError) as e:
            self.call(decision=json.dumps(d).encode())
        self.assertIn('issuanceId differs', str(e.exception))

    def test_decision_without_issuanceId_is_allowed(self):
        d = make_decision(self.sha)
        d.pop('issuanceId')
        d.pop('decisionSignature')
        d['decisionSignature'] = {'algorithm': 'Ed25519', 'keyId': AUTH_KID,
                                  'signature': base64.b64encode(AUTH_PRIV.sign(od.canonical_bytes(d))).decode()}
        c, out = self.call(decision=json.dumps(d).encode())
        self.assertTrue(c.committed)

    def test_state_without_issuanceId_rejects_supplied_issuanceId(self):
        raw, (sha, _), _, _ = signed_state()
        st = json.loads(raw); st['authorization'].pop('issuanceId', None)
        st.pop('operatorSignature'); st['operatorSignature'] = {'algorithm': 'Ed25519', 'keyId': OP_KID,
          'signature': base64.b64encode(OP_PRIV.sign(od.canonical_bytes(st))).decode()}
        raw = json.dumps(st, ensure_ascii=False, separators=(',', ':')).encode()
        sha = od.state_digests(raw)[0]
        c = FakeConn(current_target=current_tuple(raw))
        with self.assertRaises(od.DecisionError):
            self.call(conn=c, decision=json.dumps(make_decision(sha)).encode())


if __name__ == '__main__':
    unittest.main()
