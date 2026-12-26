#!/usr/bin/env python3
"""Synthetic tests for the observation decision issuer + disabled schedule connector."""
from __future__ import annotations

import base64
import copy
import hashlib
import json
import os
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

import owner_only_pilot_observation_decision as od
import owner_only_pilot_observation_issuer as oi
import owner_only_pilot_observation_schedule as sch

NOW = 1798312000.0
INST = 'inst-issuer-synthetic'
EPOCH = 7
REL = 'a' * 64
ISSUANCE = 'b' * 64


def _iso(epoch):
    return datetime.fromtimestamp(int(epoch), tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def _keypair(seed):
    priv = Ed25519PrivateKey.from_private_bytes(hashlib.sha256(seed).digest())
    pub = priv.public_key()
    pem = pub.public_bytes(serialization.Encoding.PEM,
                           serialization.PublicFormat.SubjectPublicKeyInfo).decode()
    der = pub.public_bytes(serialization.Encoding.DER,
                           serialization.PublicFormat.SubjectPublicKeyInfo)
    return priv, pem, hashlib.sha256(der).hexdigest()


OP_PRIV, OP_PUB, OP_KID = _keypair(b'issuer test operator key')
AUTH_PRIV, AUTH_PUB, AUTH_KID = _keypair(b'issuer test authority key')
AUTH_PRIV_PEM = AUTH_PRIV.private_bytes(serialization.Encoding.PEM,
                                       serialization.PrivateFormat.PKCS8,
                                       serialization.NoEncryption()).decode()


def state(issuance=ISSUANCE, issued=None, expires=None):
    issued = NOW - 600 if issued is None else issued
    expires = NOW + 600 if expires is None else expires
    auth = {'issuedAt': _iso(issued), 'expiresAt': _iso(expires),
            'scope': {'installationId': INST, 'installationEpoch': EPOCH,
                      'activeReleaseDigest': REL}}
    if issuance is not None:
        auth['issuanceId'] = issuance
    base = {'schema': 'ats.owner-only-pilot-media-runtime-state.v1', 'authorization': auth,
            'note': 'synthetic'}
    sig = OP_PRIV.sign(od.canonical_bytes(base))
    full = dict(base)
    full['operatorSignature'] = {'algorithm': 'Ed25519', 'keyId': OP_KID,
                                'signature': base64.b64encode(sig).decode()}
    raw = (json.dumps(full, ensure_ascii=False, separators=(',', ':'))).encode()
    return raw


def observation(checked=NOW - 10, revoked=False, epoch=EPOCH, release=REL):
    return {'revocation': {'revoked': revoked, 'installationEpoch': epoch,
                           'activeReleaseDigest': release, 'checkedAt': _iso(checked)}}


def decision_bytes(checked=NOW - 10):
    d = oi.build_decision(state(), observation(checked), AUTH_PRIV_PEM, now_epoch=NOW,
                          operator_public_key_pem=OP_PUB)
    return (json.dumps(d, ensure_ascii=False, separators=(',', ':')) + '\n').encode(), d


class IssuerTests(unittest.TestCase):
    def test_issue_happy_path_and_contract_binding(self):
        d = oi.build_decision(state(), observation(), AUTH_PRIV_PEM, now_epoch=NOW,
                              operator_public_key_pem=OP_PUB)
        self.assertEqual(d['schema'], od.SCHEMA)
        self.assertEqual(d['installationId'], INST)
        self.assertEqual(d['installationEpoch'], EPOCH)
        self.assertEqual(d['activeReleaseDigest'], REL)
        self.assertEqual(d['stateSha256'], od.state_digests(state())[0])
        self.assertEqual(d['issuanceId'], ISSUANCE)
        self.assertIs(d['revoked'], False)
        self.assertEqual(d['decisionSignature']['keyId'], AUTH_KID)
        od.verify_decision_signature(d, AUTH_PUB)
        od.validate_decision(d, NOW)
        self.assertEqual(d['expiresAt'], _iso(int(min(NOW - 10 + 300, NOW + 600, NOW + 300))))

    def test_issuance_id_omitted_when_state_has_none(self):
        d = oi.build_decision(state(issuance=None), observation(), AUTH_PRIV_PEM, now_epoch=NOW,
                              operator_public_key_pem=OP_PUB)
        self.assertNotIn('issuanceId', d)

    def test_revoked_observation_is_refused(self):
        with self.assertRaises(oi.IssueError) as e:
            oi.build_decision(state(), observation(revoked=True), AUTH_PRIV_PEM, now_epoch=NOW)
        self.assertIn('revoked', str(e.exception))

    def test_stale_observation_is_refused(self):
        with self.assertRaises(oi.IssueError) as e:
            oi.build_decision(state(), observation(checked=NOW - 400), AUTH_PRIV_PEM, now_epoch=NOW)
        self.assertIn('stale', str(e.exception))

    def test_wrong_epoch_or_release_is_refused(self):
        with self.assertRaises(oi.IssueError):
            oi.build_decision(state(), observation(epoch=EPOCH + 1), AUTH_PRIV_PEM, now_epoch=NOW)
        with self.assertRaises(oi.IssueError):
            oi.build_decision(state(), observation(release='c' * 64), AUTH_PRIV_PEM, now_epoch=NOW)

    def test_bad_revocation_shape_is_refused(self):
        bad = {'revocation': {'revoked': False, 'installationEpoch': EPOCH,
                              'activeReleaseDigest': REL}}
        with self.assertRaises(oi.IssueError):
            oi.validate_observation(bad, {'installationEpoch': EPOCH, 'activeReleaseDigest': REL}, NOW)
        with self.assertRaises(oi.IssueError):
            oi.validate_observation({'x': 1}, {'installationEpoch': EPOCH,
                                                'activeReleaseDigest': REL}, NOW)

    def test_state_operator_signature_mismatch_is_refused(self):
        _, other_pub, _ = _keypair(b'another operator key')
        with self.assertRaises(od.DecisionError):
            oi.build_decision(state(), observation(), AUTH_PRIV_PEM, now_epoch=NOW,
                              operator_public_key_pem=other_pub)

    def test_expiry_is_clamped_to_state_authorization_expiry(self):
        d = oi.build_decision(state(expires=NOW + 120), observation(), AUTH_PRIV_PEM,
                              now_epoch=NOW, operator_public_key_pem=OP_PUB)
        self.assertEqual(d['expiresAt'], _iso(int(NOW + 120)))

    def test_observation_too_old_for_a_positive_window_is_refused(self):
        with self.assertRaises(oi.IssueError):
            oi.build_decision(state(), observation(checked=NOW - 299.9), AUTH_PRIV_PEM,
                              now_epoch=NOW)

    def test_same_inputs_give_same_decision_digest(self):
        d1 = oi.build_decision(state(), observation(), AUTH_PRIV_PEM, now_epoch=NOW)
        d2 = oi.build_decision(state(), observation(), AUTH_PRIV_PEM, now_epoch=NOW)
        self.assertEqual(od.decision_sha256(d1), od.decision_sha256(d2))

    def test_issue_from_files_writes_and_verifies(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td)
            (p / 'state.json').write_bytes(state())
            (p / 'obs.json').write_text(json.dumps(observation()))
            (p / 'auth.key').write_text(AUTH_PRIV_PEM)
            (p / 'op.pub').write_text(OP_PUB)
            (p / 'auth.pub').write_text(AUTH_PUB)
            raw, d = oi.issue_from_files(str(p / 'state.json'), str(p / 'obs.json'),
                                         str(p / 'auth.key'), str(p / 'auth.pub'),
                                         str(p / 'op.pub'), now_epoch=NOW,
                                         out_path=str(p / 'decision.json'))
            self.assertTrue((p / 'decision.json').exists())
            self.assertEqual(json.loads(raw)['issuanceId'], ISSUANCE)


class FakeCur:
    def __init__(self, db):
        self.db = db
        self.row = None

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def execute(self, sql, params=None):
        self.db.log.append(sql)
        if sql == sch.LEDGER_PRESENT_SQL:
            self.row = (self.db.present,)
        elif sql == sch.LEDGER_MAX_CHECKED_SQL:
            self.row = (self.db.max_checked,)
        else:
            self.row = None

    def fetchone(self):
        return self.row


class FakeConn:
    def __init__(self, present=True, max_checked=None):
        self.present = present
        self.max_checked = max_checked
        self.log = []
        self.closed = False

    def cursor(self):
        return FakeCur(self)

    def close(self):
        self.closed = True


class ScheduleTests(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.dir = Path(self.td.name)
        raw, self.decision = decision_bytes()
        (self.dir / 'good.json').write_bytes(raw)
        self.raw = raw

    def tearDown(self):
        self.td.cleanup()

    def test_disabled_by_default(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop(sch.ENV_SCHEDULE_ENABLED, None)
            with self.assertRaises(sch.ScheduleError) as e:
                sch.tick(decision_dir=str(self.dir), authority_public_key_pem=AUTH_PUB,
                         operator_public_key_pem=OP_PUB, now_epoch=NOW, apply=False)
        self.assertIn('disabled', str(e.exception))

    def test_find_candidates_ignores_tampered_and_stale(self):
        bad = copy.deepcopy(self.decision); bad['installationEpoch'] = 99
        (self.dir / 'tampered.json').write_text(json.dumps(bad))
        stale = copy.deepcopy(self.decision)
        stale['checkedAt'] = _iso(NOW - 400); stale['expiresAt'] = _iso(NOW - 100)
        stale.pop('decisionSignature')
        stale['decisionSignature'] = {'algorithm': 'Ed25519', 'keyId': AUTH_KID,
                                      'signature': base64.b64encode(AUTH_PRIV.sign(od.canonical_bytes(stale))).decode()}
        (self.dir / 'stale.json').write_text(json.dumps(stale))
        cs = sch.find_candidates(str(self.dir), AUTH_PUB, NOW)
        self.assertEqual(len(cs), 1)
        self.assertEqual(cs[0]['decisionSha256'], od.decision_sha256(self.decision))

    def test_dry_run_plans_but_does_not_apply(self):
        with mock.patch.dict(os.environ, {sch.ENV_SCHEDULE_ENABLED: '1'}):
            out = sch.tick(decision_dir=str(self.dir), authority_public_key_pem=AUTH_PUB,
                           operator_public_key_pem=OP_PUB, now_epoch=NOW, apply=False)
        self.assertEqual(out['applied'], 0)
        self.assertEqual(len(out['candidates']), 1)
        self.assertIn('dry-run', out['reason'])

    def test_tick_applies_candidate_through_operator(self):
        conn = FakeConn(present=True, max_checked=None)
        called = {}
        def fake_refresh(**kw):
            called.update(kw); return {'ok': True, 'action': 'refresh_from_decision'}
        with mock.patch.dict(os.environ, {sch.ENV_SCHEDULE_ENABLED: '1'}), \
             mock.patch('owner_only_pilot_store_operator._conn_for', return_value=(conn, False)), \
             mock.patch('owner_only_pilot_store_operator.refresh_from_decision', side_effect=fake_refresh):
            out = sch.tick(decision_dir=str(self.dir), authority_public_key_pem=AUTH_PUB,
                           operator_public_key_pem=OP_PUB, now_epoch=NOW, apply=True)
        self.assertEqual(out['applied'], 1)
        self.assertEqual(called['decision_bytes'], self.raw)
        self.assertTrue(called['now_epoch'] == NOW)

    def test_tick_requires_ledger_migration(self):
        conn = FakeConn(present=False)
        with mock.patch.dict(os.environ, {sch.ENV_SCHEDULE_ENABLED: '1'}), \
             mock.patch('owner_only_pilot_store_operator._conn_for', return_value=(conn, False)):
            with self.assertRaises(sch.ScheduleError) as e:
                sch.tick(decision_dir=str(self.dir), authority_public_key_pem=AUTH_PUB,
                         operator_public_key_pem=OP_PUB, now_epoch=NOW, apply=True)
        self.assertIn('ledger migration is missing', str(e.exception))

    def test_tick_skips_non_new_observation(self):
        conn = FakeConn(present=True, max_checked=NOW - 5)
        with mock.patch.dict(os.environ, {sch.ENV_SCHEDULE_ENABLED: '1'}), \
             mock.patch('owner_only_pilot_store_operator._conn_for', return_value=(conn, False)), \
             mock.patch('owner_only_pilot_store_operator.refresh_from_decision') as rf:
            out = sch.tick(decision_dir=str(self.dir), authority_public_key_pem=AUTH_PUB,
                           operator_public_key_pem=OP_PUB, now_epoch=NOW, apply=True)
        self.assertEqual(out['applied'], 0)
        self.assertFalse(rf.called)
        self.assertIn('not a new observation', json.dumps(out))

    def test_tick_without_decisions_does_nothing(self):
        empty = Path(self.td.name) / 'empty'; empty.mkdir()
        with mock.patch.dict(os.environ, {sch.ENV_SCHEDULE_ENABLED: '1'}):
            out = sch.tick(decision_dir=str(empty), authority_public_key_pem=AUTH_PUB,
                           operator_public_key_pem=OP_PUB, now_epoch=NOW, apply=True)
        self.assertEqual(out['applied'], 0)
        self.assertIn('no fresh signed decision', out['reason'])


if __name__ == '__main__':
    unittest.main()
