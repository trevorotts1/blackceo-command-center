#!/usr/bin/env python3
"""Synthetic operator tests for integration-1347 item 2 safety fixes.

No live DB. A small in-memory fake cursor answers the operator's exact SQL and
records every statement; validation logic is exercised on the real fixture state.
"""
from __future__ import annotations

import base64
import copy
import hashlib
import json
import os
import sys
import unittest
from pathlib import Path
from unittest import mock
from types import SimpleNamespace

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

import owner_only_pilot_store_operator as sop

HERE = Path(__file__).resolve().parent
FIX = HERE.parent / "tests" / "fixtures" / "owner-only-pilot-actual-shape"
STATE = FIX / "signed-state-v3.json"
META = FIX / "operator-fixture-meta.json"
OP_PUB = (FIX / "operator-public-key-v3.pem").read_text()
PRIV = Ed25519PrivateKey.from_private_bytes(hashlib.sha256(b"synthetic operator signing seed v3").digest())
PRIV_PEM = PRIV.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                              serialization.NoEncryption()).decode()
NOW = 1798311600.0


def sign_document(doc, field, private_key_pem, exclude=()):
    """Local synthetic Ed25519 signer (replaces the external trusted_offline_operator module)."""
    base = {k: v for k, v in doc.items() if k != field and k not in exclude}
    message = sop.canonical_bytes(base)
    key = serialization.load_pem_private_key(private_key_pem.encode(), password=None)
    der = key.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    full = {k: v for k, v in doc.items() if k != field}
    return {**full, field: {"algorithm": "Ed25519", "keyId": hashlib.sha256(der).hexdigest(),
                            "signature": base64.b64encode(key.sign(message)).decode("ascii")}}

issuer = SimpleNamespace(sign_document=sign_document)

# Preflight row order: role, five privileged attrs, groups, usage/create schema,
# state sel/ins/upd/del, observation sel/ins/upd/del, installations upd/del,
# lock helper EXECUTE, reader EXECUTE, decision-ledger sel/ins/del.
GOOD_PREFLIGHT = ("ats_owner_only_operator_login", False, False, False, False, False,
                  ["ats_owner_only_operator"], True, False,
                  True, True, False, False, True, True, True, False, False, False, True, False,
                  True, True, False)


class FakeCursor:
    def __init__(self, db):
        self.db = db
        self.rows = []
        self.rowcount = 0

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def execute(self, sql, params=()):
        self.db.log.append((sql, params))
        if sql == sop.ROLE_PREFLIGHT_SQL:
            self.rows = [tuple(self.db.preflight)]
        elif sql == sop.DB_NOW_SQL:
            self.rows = [(self.db.now,)]
        elif sql == sop.STATE_HISTORY_SQL:
            self.rows = list(self.db.history)
        elif sql == sop.LOCK_INSTALLATION_SQL:
            self.rows = [self.db.inst] if self.db.inst is not None else []
        elif sql == sop.CURRENT_SQL:
            self.rows = [self.db.current] if self.db.current is not None else []
        elif sql == sop.STATE_COUNT_SQL:
            self.rows = [(self.db.state_count,)]
        elif sql == sop.STATE_EXISTS_SQL:
            self.rows = [(1,)] if self.db.state_exists else []
        elif sql == sop.INSERT_STATE_SQL:
            self.rows = [(params[0],)] if self.db.insert_ok else []
        elif sql == sop.UPSERT_OBS_SQL:
            self.rows = [(params[0],)] if self.db.obs_ok else []
        elif sql == sop.REVOKE_SQL:
            self.rows = [(params[4],)] if self.db.revoke_ok else []
        else:
            self.rows = []
        self.rowcount = len(self.rows)

    def fetchone(self):
        return self.rows.pop(0) if self.rows else None

    def fetchall(self):
        return list(self.rows)


class FakeDB:
    def __init__(self, inst=None, current=None, state_count=0, state_exists=False,
                 insert_ok=True, obs_ok=True, refresh_ok=True, revoke_ok=True,
                 now=NOW, history=None, preflight=GOOD_PREFLIGHT):
        self.inst = inst; self.current = current; self.state_count = state_count
        self.state_exists = state_exists; self.insert_ok = insert_ok; self.obs_ok = obs_ok
        self.refresh_ok = refresh_ok; self.revoke_ok = revoke_ok
        self.now = now; self.history = list(history or []); self.preflight = tuple(preflight)
        self.log = []; self.committed = False; self.rolled = False

    def cursor(self):
        return FakeCursor(self)

    def commit(self): self.committed = True
    def rollback(self): self.rolled = True
    def close(self): pass


class Operator1347Tests(unittest.TestCase):
    def setUp(self):
        self.raw = STATE.read_bytes()
        self.state = json.loads(self.raw)
        self.scope = self.state["authorization"]["scope"]
        self.id = self.scope["installationId"]
        self.epoch = self.scope["installationEpoch"]
        self.release = self.scope["activeReleaseDigest"]
        self.meta = json.loads(META.read_text())
        self.inst = (self.id, self.epoch, self.release, True)
        self.current = self.cur_tuple(self.raw)

    def cur_tuple(self, raw, revoked=False, observed=NOW - 30, fresh_until=NOW + 270, expires=None):
        st = json.loads(raw); sc = st["authorization"]["scope"]
        sha, fsha = sop.state_digests(raw)
        return (sc["installationEpoch"], sc["activeReleaseDigest"], sha, revoked,
                observed, fresh_until, sha, fsha, raw,
                expires if expires is not None else st["authorization"]["expiresAt"],
                st["authorization"]["issuedAt"], st["operatorSignature"]["keyId"],
                sc["installationEpoch"], sc["activeReleaseDigest"])

    def new_state(self, issued_at="2026-12-26T18:30:00Z", expires_at="", auth_ref=None):
        s = copy.deepcopy(self.state); s.pop("operatorSignature", None)
        s["authorization"]["issuedAt"] = issued_at
        if expires_at: s["authorization"]["expiresAt"] = expires_at
        if auth_ref is not None: s["authorization"]["authorizationRef"] = auth_ref
        return json.dumps(s, ensure_ascii=False, separators=(",", ":")).encode()

    def signed(self, state):
        return sign_document(state, "operatorSignature", PRIV_PEM, exclude=("revocation",))

    def test_off_by_default_blocks_all_mutations(self):
        for env in ({}, {sop.ENV_ENABLE: "0"}):
            with mock.patch.dict(os.environ, env, clear=False):
                os.environ.pop(sop.ENV_ENABLE, None)
                with self.assertRaises(sop.OperatorError):
                    sop.rotate(None, now_epoch=NOW, operator_public_key_pem=OP_PUB, state_bytes=self.raw)
                with self.assertRaises(sop.OperatorError):
                    sop.refresh(None, now_epoch=NOW, operator_public_key_pem=OP_PUB, installation_id=self.id)
                with self.assertRaises(sop.OperatorError):
                    sop.revoke(None, now_epoch=NOW, installation_id=self.id, reason="x")
        self.assertIs(sop.enabled({sop.ENV_ENABLE: "1"}), True)

    def test_digests_match_issued_state_metadata(self):
        self.assertEqual(sop.state_digests(self.raw), (self.meta["canonicalPayloadSha256"],
                                                        self.meta["stateFileSha256"]))
        self.assertTrue(self.raw.endswith(b"\n"))

    def test_rotation_rejects_expired_or_not_yet_valid_authorization_before_db(self):
        for raw in (self.new_state(issued_at="2026-12-26T20:00:00Z"),        # not yet valid
                    self.new_state(expires_at="2026-12-26T18:59:00Z")):    # expired
            ns = json.dumps(self.signed(json.loads(raw))).encode()
            db = FakeDB()
            with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
                with self.assertRaises(sop.OperatorError):
                    sop.rotate(db, now_epoch=NOW, operator_public_key_pem=OP_PUB, state_bytes=ns)
            self.assertEqual(db.log, [])

    def test_rotation_success_locks_verifies_and_inserts_new_state(self):
        ns = self.signed(json.loads(self.new_state()))
        db = FakeDB(inst=self.inst, current=self.current, state_count=1)
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            out = sop.rotate(db, now_epoch=NOW, operator_public_key_pem=OP_PUB,
                             state_bytes=json.dumps(ns, ensure_ascii=False,
                                                    separators=(",", ":")).encode())
        self.assertTrue(out["ok"]); self.assertTrue(db.committed)
        self.assertIn(sop.LOCK_INSTALLATION_SQL, [x[0] for x in db.log])
        self.assertIn("owner_only_pilot_lock_installation", sop.LOCK_INSTALLATION_SQL)
        self.assertIn(sop.CURRENT_SQL, [x[0] for x in db.log])
        self.assertIn(sop.INSERT_STATE_SQL, [x[0] for x in db.log])

    def test_rotation_rejects_revoked_or_duplicate_state_replay(self):
        # Current observation revoked and same digest: STATE_EXISTS refuses re-use.
        db = FakeDB(inst=self.inst, current=self.cur_tuple(self.raw, revoked=True), state_exists=True)
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with self.assertRaises(sop.OperatorError):
                sop.rotate(db, now_epoch=NOW, operator_public_key_pem=OP_PUB, state_bytes=self.raw)
        self.assertFalse(db.committed)

    def test_rotation_rejects_stale_current_observation_and_epoch_mismatch(self):
        db = FakeDB(inst=self.inst, current=self.cur_tuple(self.raw, fresh_until=NOW - 1))
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with self.assertRaises(sop.OperatorError):
                sop.rotate(db, now_epoch=NOW, operator_public_key_pem=OP_PUB,
                           state_bytes=self.signed(json.loads(self.new_state())))
        badinst = (self.id, self.epoch + 1, self.release, True)
        db2 = FakeDB(inst=badinst, current=self.current)
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with self.assertRaises(sop.OperatorError):
                sop.rotate(db2, now_epoch=NOW, operator_public_key_pem=OP_PUB,
                           state_bytes=self.signed(json.loads(self.new_state())))
        self.assertFalse(db2.committed)

    def test_rotation_rejects_older_state_by_issued_at(self):
        ns = self.signed(json.loads(self.new_state(issued_at="2026-12-26T17:00:00Z")))
        db = FakeDB(inst=self.inst, current=self.current)
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with self.assertRaises(sop.OperatorError):
                sop.rotate(db, now_epoch=NOW, operator_public_key_pem=OP_PUB, state_bytes=ns)

    def test_legacy_blind_refresh_is_retired_and_no_refresh_sql_remains(self):
        db = FakeDB(inst=self.inst, current=self.current)
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with self.assertRaisesRegex(sop.OperatorError, "legacy blind refresh is retired"):
                sop.refresh(db, now_epoch=NOW, operator_public_key_pem=OP_PUB, installation_id=self.id)
        self.assertFalse(db.committed); self.assertEqual(db.log, [])
        self.assertFalse(hasattr(sop, "REFRESH_SQL"))
        with self.assertRaises(SystemExit):
            sop.main(["refresh", "--installation-id", "i", "--operator-public-key", "k"])

    def test_refresh_from_decision_uses_operator_preflight_and_shared_conn(self):
        db = FakeDB(inst=self.inst, current=self.current)
        called = {}
        def fake(**kw):
            called.update(kw); return {"ok": True, "action": "refresh_from_decision"}
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}), \
             mock.patch.object(sop.observation_decision, "refresh_from_decision", side_effect=fake):
            out = sop.refresh_from_decision(conn=db, now_epoch=NOW,
                                            authority_public_key_pem="authority",
                                            operator_public_key_pem=OP_PUB,
                                            decision_bytes=b"{}")
        self.assertTrue(out["ok"]); self.assertIs(called["conn"], db)
        self.assertEqual(called["now_epoch"], NOW)
        self.assertIn(sop.ROLE_PREFLIGHT_SQL, [x[0] for x in db.log])

    def test_refresh_from_decision_preflight_blocks_missing_ledger_privileges(self):
        p = list(GOOD_PREFLIGHT); p[21] = False
        db = FakeDB(inst=self.inst, current=self.current, preflight=p)
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with self.assertRaisesRegex(sop.OperatorError, "ledger_select"):
                sop.refresh_from_decision(conn=db, now_epoch=NOW,
                                           authority_public_key_pem="a",
                                           operator_public_key_pem=OP_PUB,
                                           decision_bytes=b"{}")
        self.assertFalse(db.committed)

    def test_revoke_is_explicit_and_requires_a_row(self):
        db = FakeDB(inst=self.inst, current=self.current)
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            out = sop.revoke(db, now_epoch=NOW, installation_id=self.id, reason="owner stop")
        self.assertTrue(out["ok"]); self.assertTrue(db.committed)
        self.assertIn("revoked=true", sop.REVOKE_SQL)
        bad = FakeDB(inst=self.inst, current=self.current, revoke_ok=False)
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with self.assertRaises(sop.OperatorError):
                sop.revoke(bad, now_epoch=NOW, installation_id=self.id, reason="owner stop")
        self.assertTrue(bad.rolled)

    def test_main_off_by_default_when_apply_requested(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop(sop.ENV_ENABLE, None)
            rc = sop.main(["revoke", "--installation-id", "i", "--reason", "x", "--apply"])
        self.assertEqual(rc, 2)

    def test_read_function_uses_database_clock_not_parameter(self):
        mig = (HERE.parent / "migration-owner-only-pilot-store.sql").read_text()
        self.assertNotIn("p_now_ms", mig)
        self.assertIn("v.fresh_until > now()", mig)
        self.assertIn("v.authorization_expires_at > now()", mig)
        self.assertIn("v.observed_at <= now() + interval '300 seconds'", mig)
        self.assertIn("owner_only_pilot_lock_installation", sop.LOCK_INSTALLATION_SQL)
        self.assertIn("FOR UPDATE OF o", sop.CURRENT_SQL)
        self.assertIn("CREATE OR REPLACE FUNCTION owner_only_pilot_lock_installation", mig)
        self.assertIn("FOR UPDATE", mig)
        self.assertIn("'ats_owner_only_operator'", mig)
        self.assertIn("'ats_owner_only_operator_login'", mig)

    def _recover_state(self, issued_at="2026-12-26T18:30:00Z", expires_at="", auth_ref="recovery-auth-2",
                       issuance_id="auto"):
        ns = json.loads(self.new_state(issued_at=issued_at, expires_at=expires_at, auth_ref=auth_ref))
        if issuance_id == "auto":
            issuance_id = hashlib.sha256(("issuance:" + auth_ref + ":" + issued_at + ":" + expires_at).encode()).hexdigest()
        if issuance_id is not None:
            ns["authorization"]["issuanceId"] = issuance_id
        return json.dumps(self.signed(ns), ensure_ascii=False, separators=(",", ":")).encode()

    def _history(self):
        return [(sop.state_digests(self.raw)[0], self.raw)]

    def test_recover_allows_missing_stale_or_expired_previous_observation(self):
        ns = self._recover_state()
        for current in (None, self.cur_tuple(self.raw, fresh_until=NOW - 1),
                        self.cur_tuple(self.raw, expires="2026-12-26T18:00:00Z")):
            db = FakeDB(inst=self.inst, current=current, state_count=1, history=self._history())
            with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
                out = sop.recover(db, operator_public_key_pem=OP_PUB, state_bytes=ns)
            self.assertTrue(out["ok"]); self.assertEqual(out["action"], "recover")
            self.assertTrue(db.committed)
            self.assertNotIn(sop.CURRENT_SQL, [x[0] for x in db.log])
            self.assertEqual(sum(1 for x in db.log if x[0] == sop.INSERT_STATE_SQL), 1)
            self.assertEqual(sum(1 for x in db.log if x[0] == sop.UPSERT_OBS_SQL), 1)

    def test_recover_requires_prior_evidence_and_active_matching_registration(self):
        ns = self._recover_state()
        db = FakeDB(inst=self.inst, state_count=0, history=[])
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with self.assertRaisesRegex(sop.OperatorError, "prior owner-only state evidence"):
                sop.recover(db, operator_public_key_pem=OP_PUB, state_bytes=ns)
        self.assertFalse(db.committed)
        inactive = (self.id, self.epoch, self.release, False)
        db2 = FakeDB(inst=inactive, state_count=1, history=self._history())
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with self.assertRaisesRegex(sop.OperatorError, "inactive"):
                sop.recover(db2, operator_public_key_pem=OP_PUB, state_bytes=ns)
        wrong = (self.id, self.epoch + 1, self.release, True)
        db3 = FakeDB(inst=wrong, state_count=1, history=self._history())
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with self.assertRaisesRegex(sop.OperatorError, "epoch/release"):
                sop.recover(db3, operator_public_key_pem=OP_PUB, state_bytes=ns)

    def test_recover_allows_same_original_approval_renewal_but_rejects_replay(self):
        old_ref = self.state["authorization"]["authorizationRef"]
        renewed = self._recover_state(auth_ref=old_ref)
        db_ref = FakeDB(inst=self.inst, state_count=1, history=self._history())
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            out = sop.recover(db_ref, operator_public_key_pem=OP_PUB, state_bytes=renewed)
        self.assertTrue(out["ok"]); self.assertTrue(db_ref.committed)
        self.assertEqual(out["stateSha256"], sop.state_digests(renewed)[0])
        self.assertNotEqual(out["stateSha256"], sop.state_digests(self.raw)[0])
        self.assertEqual(json.loads(renewed)["authorization"]["authorizationRef"], old_ref)
        self.assertEqual(sum(1 for x in db_ref.log if x[0] == sop.INSERT_STATE_SQL), 1)

        ns = self._recover_state(auth_ref="recovery-auth-3")
        replay = FakeDB(inst=self.inst, state_count=1, state_exists=True, history=self._history())
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with self.assertRaisesRegex(sop.OperatorError, "already exists"):
                sop.recover(replay, operator_public_key_pem=OP_PUB, state_bytes=ns)
        self.assertFalse(replay.committed)

        # Same signed authorization object / fingerprint with a new state digest: refused.
        prior_new_doc = json.loads(ns); prior_new_doc.pop("operatorSignature", None)
        prior_new_doc["renewalProbe"] = "same-auth-different-digest"
        same_auth = json.dumps(self.signed(prior_new_doc), ensure_ascii=False,
                               separators=(",", ":")).encode()
        self.assertNotEqual(sop.state_digests(same_auth)[0], sop.state_digests(ns)[0])
        db_same = FakeDB(inst=self.inst, state_count=1,
                         history=[(sop.state_digests(self.raw)[0], self.raw),
                                  (sop.state_digests(ns)[0], ns)])
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with self.assertRaisesRegex(sop.OperatorError, "not distinct"):
                sop.recover(db_same, operator_public_key_pem=OP_PUB, state_bytes=same_auth)
        self.assertFalse(db_same.committed)

    def test_recover_requires_issuance_id_and_rejects_reuse_or_legacy_collision(self):
        for candidate in (self._recover_state(issuance_id=None),
                          self._recover_state(issuance_id="A" * 64),
                          self._recover_state(issuance_id="a" * 63)):
            db = FakeDB(inst=self.inst, state_count=1, history=self._history())
            with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
                with self.assertRaisesRegex(sop.OperatorError, "issuanceId"):
                    sop.recover(db, operator_public_key_pem=OP_PUB, state_bytes=candidate)
            self.assertFalse(db.committed)
        first = self._recover_state(auth_ref="recovery-auth-first", issuance_id="1" * 64)
        reused = self._recover_state(auth_ref="recovery-auth-second", issuance_id="1" * 64)
        db_reuse = FakeDB(inst=self.inst, state_count=1,
                          history=[(sop.state_digests(self.raw)[0], self.raw),
                                   (sop.state_digests(first)[0], first)])
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with self.assertRaisesRegex(sop.OperatorError, "issuanceId was already used"):
                sop.recover(db_reuse, operator_public_key_pem=OP_PUB, state_bytes=reused)
        self.assertFalse(db_reuse.committed)
        legacy_fp = hashlib.sha256(sop.canonical_bytes(self.state["authorization"])).hexdigest()
        collision = self._recover_state(auth_ref="legacy-collision", issuance_id=legacy_fp)
        db_collision = FakeDB(inst=self.inst, state_count=1, history=self._history())
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with self.assertRaisesRegex(sop.OperatorError, "legacy authorization fingerprint"):
                sop.recover(db_collision, operator_public_key_pem=OP_PUB, state_bytes=collision)
        self.assertFalse(db_collision.committed)

        old_issue = self._recover_state(issued_at="2026-12-26T17:00:00Z",
                                        expires_at="2026-12-27T17:00:00Z",
                                        auth_ref="recovery-auth-old")
        db_old = FakeDB(inst=self.inst, state_count=1, history=self._history())
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with self.assertRaisesRegex(sop.OperatorError, "strictly newer"):
                sop.recover(db_old, operator_public_key_pem=OP_PUB, state_bytes=old_issue)
        self.assertFalse(db_old.committed)

    def test_recover_uses_database_clock_only_and_boundary_checks(self):
        from datetime import datetime, timezone
        iso = lambda t: datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        exact = self._recover_state(issued_at=iso(NOW), auth_ref="dbclock-exact")
        db = FakeDB(inst=self.inst, state_count=1, history=self._history())
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with mock.patch.object(sop.time, "time", return_value=NOW + 90000):
                out = sop.recover(db, operator_public_key_pem=OP_PUB, state_bytes=exact)
        self.assertTrue(out["ok"])  # Python clock says expired; DB now says valid
        db_late = FakeDB(inst=self.inst, state_count=1, history=self._history(), now=NOW + 90000)
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with mock.patch.object(sop.time, "time", return_value=NOW):
                with self.assertRaisesRegex(sop.OperatorError, "expired or not yet valid"):
                    sop.recover(db_late, operator_public_key_pem=OP_PUB, state_bytes=exact)
        not_yet = self._recover_state(issued_at=iso(NOW + 1), auth_ref="dbclock-later")
        db_early = FakeDB(inst=self.inst, state_count=1, history=self._history(), now=NOW)
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with self.assertRaisesRegex(sop.OperatorError, "expired or not yet valid"):
                sop.recover(db_early, operator_public_key_pem=OP_PUB, state_bytes=not_yet)
        expired = self._recover_state(issued_at="2026-12-26T18:30:00Z",
                                      expires_at=iso(NOW), auth_ref="dbclock-expired")
        db_expired = FakeDB(inst=self.inst, state_count=1, history=self._history(), now=NOW)
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            with self.assertRaisesRegex(sop.OperatorError, "expired or not yet valid"):
                sop.recover(db_expired, operator_public_key_pem=OP_PUB, state_bytes=expired)

    def test_role_preflight_rejects_admin_reader_or_missing_grants(self):
        ns = self._recover_state(auth_ref="preflight-test")
        cases = []
        p = list(GOOD_PREFLIGHT); p[0] = "postgres"; cases.append(p)
        p = list(GOOD_PREFLIGHT); p[1] = True; cases.append(p)
        p = list(GOOD_PREFLIGHT); p[6] = ["ats_owner_only_operator", "ats_owner_only_reader"]; cases.append(p)
        p = list(GOOD_PREFLIGHT); p[6] = ["ats_owner_only_operator", "neondb_owner"]; cases.append(p)
        p = list(GOOD_PREFLIGHT); p[19] = False; cases.append(p)
        p = list(GOOD_PREFLIGHT); p[17] = True; cases.append(p)
        p = list(GOOD_PREFLIGHT); p[20] = True; cases.append(p)
        p = list(GOOD_PREFLIGHT); p[21] = False; cases.append(p)
        p = list(GOOD_PREFLIGHT); p[22] = False; cases.append(p)
        p = list(GOOD_PREFLIGHT); p[23] = True; cases.append(p)
        for pre in cases:
            db = FakeDB(inst=self.inst, state_count=1, history=self._history(), preflight=pre)
            with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
                with self.assertRaisesRegex(sop.OperatorError, "operator role preflight"):
                    sop.recover(db, operator_public_key_pem=OP_PUB, state_bytes=ns)
            self.assertFalse(db.committed)

    def test_operator_url_requires_target_and_tls_pin(self):
        from urllib.parse import quote
        cert = str(FIX / "operator-public-key-v3.pem")
        good = ("postgresql://op:secret@db.example.test:5432/neondb?sslmode=verify-full"
                "&sslrootcert=" + quote(cert))
        cfg = sop._validate_operator_url(good, "db.example.test:5432/neondb")
        self.assertEqual((cfg["host"], cfg["port"], cfg["database"]),
                         ("db.example.test", 5432, "neondb"))
        for url in (good.replace("sslmode=verify-full", "sslmode=require"),
                    good.split("?")[0]):
            with self.assertRaises(sop.OperatorError):
                sop._validate_operator_url(url, "db.example.test:5432/neondb")
        with self.assertRaises(sop.OperatorError):
            sop._validate_operator_url(good, "db.example.test:5432/other")
        with self.assertRaises(sop.OperatorError):
            sop._validate_operator_url(good.split("&")[0], "db.example.test:5432/neondb")
        local = "postgresql://op:secret@127.0.0.1:5432/postgres"
        self.assertTrue(sop._validate_operator_url(local, "127.0.0.1:5432/postgres", True)["allow_local_insecure"])
        with mock.patch.dict(os.environ, {"OWNER_ONLY_PILOT_DATABASE_URL": good,
                                            "DATABASE_URL": good}, clear=True):
            with self.assertRaises(sop.OperatorError):
                sop._operator_connection_config()

    def test_disable_revokes_observation_non_destructively(self):
        db = FakeDB(inst=self.inst, current=self.current, state_count=1)
        with mock.patch.dict(os.environ, {sop.ENV_ENABLE: "1"}):
            out = sop.disable(db, now_epoch=NOW, installation_id=self.id, reason="incident stop")
        self.assertEqual(out["action"], "disable"); self.assertTrue(out["ok"]); self.assertTrue(db.committed)
        self.assertIn(sop.REVOKE_SQL, [x[0] for x in db.log])
        self.assertNotIn(sop.INSERT_STATE_SQL, [x[0] for x in db.log])
        self.assertFalse(any(("TRUNCATE" in s.upper() or "DROP " in s.upper()) for s, _ in db.log))

if __name__ == "__main__":
    unittest.main(verbosity=2)