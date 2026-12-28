#!/usr/bin/env python3
"""The observation tool against the same synthetic fake database as the decision tests."""
from __future__ import annotations

import io
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest import mock

from cryptography.hazmat.primitives import serialization

import owner_only_pilot_observe as observe
import owner_only_pilot_observation_decision as od
import owner_only_pilot_store_operator as sop
import test_owner_only_pilot_observation_decision as base


class Cursor(base.FakeCursor):
    def execute(self, sql, params=None):
        if sql == sop.DB_NOW_SQL:
            self.rows = [(self.db.now,)]
            return
        if sql == self.db.die_at:
            raise KeyboardInterrupt
        super().execute(sql, params)


class Conn(base.FakeConn):
    def __init__(self, revoked=False, expires=None, now=base.NOW, die_at=None):
        raw, (state_sha, file_sha), issued, expires = base.signed_state(expires=expires)
        super().__init__(current_target=(
            base.EPOCH, base.REL, state_sha, revoked, base.NOW - 30, base.NOW + 270,
            state_sha, file_sha, raw, expires, issued, base.OP_KID, base.EPOCH, base.REL))
        self.now = now
        self.die_at = die_at

    def cursor(self):
        return Cursor(self)

    def rollback(self):
        self.rolled = True


class ObserveTest(unittest.TestCase):
    def setUp(self):
        patches = (mock.patch.dict(os.environ, {sop.ENV_ENABLE: '1'}),
                   mock.patch.object(observe.time, 'time', lambda: base.NOW))
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.key = os.path.join(folder.name, 'authority.key')
        with open(self.key, 'wb') as handle:
            handle.write(base.AUTH_PRIV.private_bytes(
                serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption()))
        os.chmod(self.key, 0o600)

    def run_observe(self, conn, apply=True, release=base.REL, public=base.AUTH_PUB, key=None):
        return observe.observe(base.INST, release, base.OP_PUB, public, key or self.key, apply, conn)

    def refused(self, why, conn, **kwargs):
        with self.assertRaisesRegex((sop.OperatorError, od.DecisionError), why):
            self.run_observe(conn, **kwargs)
        self.assertFalse(conn.committed)

    def test_applies_what_it_read_for_at_most_300_seconds(self):
        conn = Conn()
        out = self.run_observe(conn)
        self.assertTrue(conn.committed)
        self.assertEqual(out['observedAt'], base.NOW)
        self.assertLessEqual(out['freshUntil'], base.NOW + 300)

    def test_dry_run_reads_only_and_opens_no_private_key(self):
        conn = Conn()
        out = self.run_observe(conn, apply=False, key='/absent')
        self.assertEqual(out['wouldSign']['activeReleaseDigest'], base.REL)
        self.assertFalse(conn.committed)
        self.assertNotIn(od.INSERT_DECISION_SQL, conn.executed)

    def test_refusals(self):
        self.refused('another release', Conn(), release='f' * 64)
        self.refused('revoked', Conn(revoked=True))
        self.refused('expired', Conn(expires=base.NOW - 1))
        self.refused('clock', Conn(now=base.NOW + 3600))
        self.refused('keyId mismatch', Conn(), public=base.OP_PUB)

    def test_key_readable_by_others_is_refused(self):
        os.chmod(self.key, 0o644)
        self.refused('owner only', Conn())

    def test_the_observation_expires(self):
        sent = {}
        real = sop.refresh_from_decision
        with mock.patch.object(sop, 'refresh_from_decision',
                               lambda **kw: sent.update(kw) or real(**kw)):
            self.run_observe(Conn())
        with self.assertRaisesRegex(od.DecisionError, 'stale'):
            od.refresh_from_decision(conn=Conn(), now_epoch=base.NOW + 301,
                                     authority_public_key_pem=base.AUTH_PUB,
                                     operator_public_key_pem=base.OP_PUB,
                                     decision_bytes=sent['decision_bytes'])

    def test_killed_halfway_commits_nothing(self):
        conn = Conn(die_at=od.UPDATE_OBS_SQL)
        with self.assertRaises(KeyboardInterrupt):
            self.run_observe(conn)
        self.assertFalse(conn.committed)

    def test_command_line_never_prints_the_key(self):
        public = os.path.join(os.path.dirname(self.key), 'operator.pub')
        with open(public, 'w', encoding='ascii') as handle:
            handle.write(base.OP_PUB)
        for release, code, expected in ((base.REL, 0, '"ok": true'), ('f' * 64, 2, 'another release')):
            out = io.StringIO()
            with redirect_stdout(out):
                result = observe.main(['--installation-id', base.INST, '--release-digest', release,
                                       '--operator-public-key', public, '--authority-public-key', public,
                                       '--authority-private-key', self.key], conn=Conn())
            self.assertEqual(result, code, out.getvalue())
            self.assertIn(expected, out.getvalue())
            self.assertNotIn('PRIVATE', out.getvalue())

    def cli(self, url, args, target='host.invalid:5432/db'):
        env = dict(os.environ, **{sop.ENV_ENABLE: '1', sop.ENV_DB: url, sop.ENV_EXPECTED_TARGET: target,
                                  sop.ENV_ALLOW_LOCAL_INSECURE: '1'})
        tool = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'owner_only_pilot_observe.py')
        done = subprocess.run([sys.executable, '-B', tool, *args], env=env, capture_output=True, text=True)
        shown = done.stdout + done.stderr
        self.assertEqual(done.returncode, 2, shown)
        self.assertNotIn('CANARY', shown, url)
        self.assertNotIn('PASSWORD', shown, url)
        return shown

    def test_a_database_address_that_fails_never_shows_its_password(self):
        public = os.path.join(os.path.dirname(self.key), 'operator.pub')
        with open(public, 'w', encoding='ascii') as handle:
            handle.write(base.OP_PUB)
        args = ['--installation-id', base.INST, '--release-digest', base.REL, '--operator-public-key']
        tls = '?sslmode=verify-full&sslrootcert=' + public
        for url, target in (
                ('"postgres://nobody:CANARYPASSWORD@host.invalid/db"', 'host.invalid:5432/db'),
                ('postgres://nobody:CANARY#PASSWORD@host.invalid/db', 'host.invalid:5432/db'),
                ('postgres://nobody:CANARYPASSWORD@[host.invalid/db', 'host.invalid:5432/db'),
                ('postgres://nobody:CANARYPASSWORD@host.invalid/db' + tls, 'host.invalid:5432/db'),
                ('postgres://nobody:CANARYPASSWORD@127.0.0.1:1/db', '127.0.0.1:1/db')):
            # An early refusal, then a run that reaches the database call.
            self.cli(url, args + ['/absent'], target)
            self.cli(url, args + [public], target)

    def test_a_key_or_address_typed_in_the_wrong_place_is_not_echoed(self):
        url = 'postgres://nobody:CANARYPASSWORD@host.invalid/db'
        args = ['--installation-id', base.INST, '--release-digest', base.REL, '--operator-public-key']
        self.assertIn('--operator-public-key', self.cli(url, args + ['CANARY PRIVATE KEY']))
        self.assertIn('bad command line', self.cli(url, args + ['/absent', url]))


if __name__ == '__main__':
    unittest.main()
