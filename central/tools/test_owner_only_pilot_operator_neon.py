#!/usr/bin/env python3
"""Offline regressions for the operator Neon connection + sslrootcert URI fix.

Self-contained synthetic fixtures only: no live database, no network, no real
certificates or secrets, and no dependency on missing central/tests/fixtures.
Runs on macOS and Linux using portable POSIX fd APIs (os.pipe/os.dup/os.fstat)
and mocked socket.socket(fileno=...), socket.getaddrinfo and os.dup for the
duplicate-fd peer checks.
"""
from __future__ import annotations

import contextlib
import os
import shutil
import socket
import sys
import tempfile
import types
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from urllib.parse import quote, quote_plus, urlencode

import owner_only_pilot_store_operator as sop

try:
    from psycopg2.extensions import parse_dsn as _parse_dsn
except Exception:  # pragma: no cover - optional libpq parser
    _parse_dsn = None


EXPECTED_TARGET_SQL = (
    "SELECT current_database(), inet_server_addr()::text, inet_server_port()"
)
NEON_HOST = "ep-synthetic-branch-123456.us-east-2.aws.neon.tech"
NEON_POOLER_HOST = "ep-synthetic-branch-123456-pooler.us-east-2.aws.neon.tech"
NEON_PORT = 5432
NEON_DB = "neondb"
NEON_TARGET = f"{NEON_HOST}:{NEON_PORT}/{NEON_DB}"
NORMAL_HOST = "db.example.test"
NORMAL_PORT = 5432
NORMAL_DB = "neondb"
NORMAL_TARGET = f"{NORMAL_HOST}:{NORMAL_PORT}/{NORMAL_DB}"

# Synthetic documentation addresses (no live hosts).
PUBLIC_IP = "203.0.113.10"
PUBLIC_IP6 = "2001:db8::10"
OTHER_IP = "198.51.100.20"
NON_LINK_LOCAL_IP = "10.0.0.5"
LINK_LOCAL_CIDR = "169.254.1.2/32"
LINK_LOCAL_CIDR6 = "fe80::1/128"

ENV_DB = "OWNER_ONLY_PILOT_OPERATOR_DATABASE_URL"
ENV_TARGET = "OWNER_ONLY_PILOT_OPERATOR_EXPECTED_TARGET"


class _FakeCursor:
    def __init__(self, conn):
        self.conn = conn

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql, params=None):
        self.conn.statements.append((sql, params))
        if sql != EXPECTED_TARGET_SQL:
            raise AssertionError("unexpected operator target SQL")

    def fetchone(self):
        return self.conn.row

    def close(self):
        pass


class _FakeConnBase:
    """Fake connection without fileno(), for normal/early-failure paths."""

    def __init__(self, row, *, ssl_in_use=True):
        self.row = row
        self.info = SimpleNamespace(ssl_in_use=ssl_in_use)
        self.statements = []
        self.closed = False

    def cursor(self):
        return _FakeCursor(self)

    def close(self):
        self.closed = True


class _FakeConn(_FakeConnBase):
    """Fake connection exposing a real OS fd via fileno()."""

    def __init__(self, row, *, fd, ssl_in_use=True):
        super().__init__(row, ssl_in_use=ssl_in_use)
        self._fd = fd

    def fileno(self):
        return self._fd


class _PeerEnv:
    """Portable macOS/Linux peer-resolution harness.

    Creates a real os.pipe() fd as the original connection fd, spies on os.dup,
    wraps the duplicate with a fake socket (which closes the real duplicate fd),
    and patches socket.getaddrinfo to return synthetic addresses.
    """

    def __init__(self, dns_sockaddrs, peer, *, dns_error=None, peer_error=None,
                 socket_init_error=None, dup_error=None):
        self.dns_sockaddrs = list(dns_sockaddrs)
        self.peer = peer
        self.dns_error = dns_error
        self.peer_error = peer_error
        self.socket_init_error = socket_init_error
        self.dup_error = dup_error
        self.gai_calls = []
        self.dup_calls = []
        self.dup_fds = []
        self.sockets = []
        self.real_dup = os.dup
        self.original_fd = None
        self._other_fd = None
        self._stack = None

    def __enter__(self):
        r, w = os.pipe()
        self.original_fd, self._other_fd = r, w
        env = self

        def spy_dup(fd):
            env.dup_calls.append(fd)
            if env.dup_error is not None:
                raise env.dup_error
            newfd = env.real_dup(fd)
            env.dup_fds.append(newfd)
            return newfd

        class FakeSocket:
            def __init__(self, *args, **kwargs):
                if "fileno" not in kwargs:
                    raise AssertionError(
                        "socket.socket must receive fileno= keyword (not fromfd)"
                    )
                self.fd = kwargs["fileno"]
                self.args = args
                self.kwargs = kwargs
                self.closed = False
                self.getpeername_called = False
                env.sockets.append(self)
                if env.socket_init_error is not None:
                    raise env.socket_init_error

            def fileno(self):
                return self.fd

            def getpeername(self):
                self.getpeername_called = True
                if env.peer_error is not None:
                    raise env.peer_error
                return env.peer

            def close(self):
                if not self.closed:
                    self.closed = True
                    os.close(self.fd)

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                self.close()
                return False

        def fake_getaddrinfo(host, port, *args, **kwargs):
            env.gai_calls.append((host, port, args, kwargs))
            if env.dns_error is not None:
                raise env.dns_error
            entries = []
            for ip, dns_port in env.dns_sockaddrs:
                if ":" in ip:
                    sockaddr = (ip, int(dns_port), 0, 0)
                    family = socket.AF_INET6
                else:
                    sockaddr = (ip, int(dns_port))
                    family = socket.AF_INET
                entries.append(
                    (family, socket.SOCK_STREAM, socket.IPPROTO_TCP, "", sockaddr)
                )
            return entries

        self._stack = contextlib.ExitStack()
        self._stack.enter_context(mock.patch("os.dup", side_effect=spy_dup))
        self._stack.enter_context(mock.patch("socket.socket", FakeSocket))
        self._stack.enter_context(
            mock.patch("socket.getaddrinfo", side_effect=fake_getaddrinfo)
        )
        self._stack.enter_context(
            mock.patch(
                "socket.fromfd",
                side_effect=AssertionError("socket.fromfd must not be used"),
            )
        )
        return self

    def __exit__(self, *exc):
        try:
            if self._stack is not None:
                self._stack.close()
        finally:
            for fd in [self.original_fd, self._other_fd] + list(self.dup_fds):
                if fd is None:
                    continue
                try:
                    os.close(fd)
                except OSError:
                    pass
        return False

    def assert_original_open(self):
        try:
            os.fstat(self.original_fd)
        except OSError as exc:
            raise AssertionError("original connection fd was closed") from exc

    def assert_duplicates_closed(self):
        for fd in self.dup_fds:
            try:
                os.fstat(fd)
            except OSError:
                continue
            raise AssertionError("duplicated fd was not closed")


class OperatorNeonRegressionTests(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.mkdtemp(prefix="sop-neon-")
        self.addCleanup(shutil.rmtree, self.tmpdir, True)
        self.cert_plain = self._mkfile("ca.pem")
        self.cert_plus = self._mkfile("ca+prod.pem")
        self.cert_space = self._mkfile("ca space.pem")
        nested = os.path.join(self.tmpdir, "nested dir+inner", "deeper dir")
        os.makedirs(nested)
        self.cert_combined = self._mkfile(
            os.path.join(nested, "ca+prod cert.pem")
        )

    def _mkfile(self, name):
        path = name if os.path.isabs(name) else os.path.join(self.tmpdir, name)
        with open(path, "w", encoding="ascii") as fh:
            fh.write("SYNTHETIC TEST CA\n")
        return path

    @staticmethod
    def _url(host, port, database, query, userinfo="op:secret"):
        return f"postgresql://{userinfo}@{host}:{port}/{database}?{query}"

    @staticmethod
    def _sslrootcert_raw(url):
        query = url.split("?", 1)[1]
        for segment in query.split("&"):
            key, sep, value = segment.partition("=")
            if key == "sslrootcert":
                if not sep:
                    raise AssertionError("sslrootcert query option is malformed")
                return value
        raise AssertionError("sslrootcert query option is missing")

    def _neon_cfg(self, cert=None, sslmode="verify-full"):
        cert = self.cert_plain if cert is None else cert
        url = self._url(
            NEON_HOST,
            NEON_PORT,
            NEON_DB,
            f"sslmode={sslmode}&sslrootcert={quote(cert, safe='/')}",
        )
        return sop._validate_operator_url(url, NEON_TARGET)

    def _normal_cfg(self, cert=None, sslmode="verify-full"):
        cert = self.cert_plain if cert is None else cert
        url = self._url(
            NORMAL_HOST,
            NORMAL_PORT,
            NORMAL_DB,
            f"sslmode={sslmode}&sslrootcert={quote(cert, safe='/')}",
        )
        return sop._validate_operator_url(url, NORMAL_TARGET)

    # A. Neon direct host success -----------------------------------------

    def test_neon_direct_host_classification_exact_and_lookalike(self):
        self.assertTrue(sop._is_neon_direct_host(NEON_HOST))
        self.assertTrue(sop._is_neon_direct_host(NEON_HOST.upper()))
        for host in (
            NEON_POOLER_HOST,
            "evilneon.tech",
            "other.neon.tech",
            "x.neon.tech.attacker.test",
            "db.example.test",
        ):
            with self.subTest(host=host):
                self.assertFalse(sop._is_neon_direct_host(host))

    def test_ambiguous_ca_requires_explicit_encoding(self):
        self._mkfile("ca prod.pem")
        url = self._url(NEON_HOST, NEON_PORT, NEON_DB, "sslmode=verify-full&sslrootcert=" + self.cert_plus)
        with self.assertRaisesRegex(sop.OperatorError, "ambiguous sslrootcert"):
            sop._validate_operator_url(url, NEON_TARGET)
        explicit = url.replace("+", "%2B")
        self.assertEqual(sop._validate_operator_url(explicit, NEON_TARGET)["sslrootcert"], self.cert_plus)

    def test_neon_url_validation_success_sets_expected_cfg(self):
        cfg = self._neon_cfg(self.cert_plain)
        self.assertIs(cfg["neon_direct"], True)
        self.assertIs(cfg["allow_local_insecure"], False)
        self.assertEqual(cfg["host"], NEON_HOST)
        self.assertEqual(cfg["port"], NEON_PORT)
        self.assertEqual(cfg["database"], NEON_DB)
        self.assertEqual(cfg["sslmode"], "verify-full")
        self.assertEqual(cfg["sslrootcert"], self.cert_plain)
        self.assertTrue(cfg["url"].startswith(f"postgresql://op:secret@{NEON_HOST}:{NEON_PORT}/{NEON_DB}?"))

    def test_neon_verify_success_link_local_ipv4_with_duplicate_fd(self):
        cfg = self._neon_cfg()
        with _PeerEnv([(PUBLIC_IP, NEON_PORT)], (PUBLIC_IP, NEON_PORT)) as env:
            conn = _FakeConn(
                (NEON_DB, LINK_LOCAL_CIDR, NEON_PORT),
                fd=env.original_fd,
                ssl_in_use=True,
            )
            sop._verify_connected_target(conn, cfg)
            self.assertEqual(
                [sql for sql, _ in conn.statements], [EXPECTED_TARGET_SQL]
            )
            self.assertTrue(env.dup_calls)
            self.assertEqual(env.dup_calls, [env.original_fd])
            self.assertEqual(len(env.dup_fds), 1)
            self.assertEqual(len(env.sockets), 1)
            sock = env.sockets[0]
            self.assertEqual(sock.fd, env.dup_fds[0])
            self.assertTrue(sock.getpeername_called)
            self.assertTrue(sock.closed)
            env.assert_duplicates_closed()
            env.assert_original_open()
            self.assertTrue(env.gai_calls)
            self.assertEqual(env.gai_calls[0][0], NEON_HOST)
            self.assertEqual(int(env.gai_calls[0][1]), NEON_PORT)

    def test_neon_verify_success_backend_equals_dns_ipv4(self):
        cfg = self._neon_cfg()
        with _PeerEnv([(PUBLIC_IP, NEON_PORT)], (PUBLIC_IP, NEON_PORT)) as env:
            conn = _FakeConn(
                (NEON_DB, PUBLIC_IP, NEON_PORT),
                fd=env.original_fd,
                ssl_in_use=True,
            )
            sop._verify_connected_target(conn, cfg)
            env.assert_duplicates_closed()
            env.assert_original_open()

    def test_neon_verify_success_ipv6_link_local_and_ipv6_peer_tuple(self):
        cfg = self._neon_cfg()
        peer6 = (PUBLIC_IP6, NEON_PORT, 0, 0)
        with _PeerEnv([(PUBLIC_IP6, NEON_PORT)], peer6) as env:
            conn = _FakeConn(
                (NEON_DB, LINK_LOCAL_CIDR6, NEON_PORT),
                fd=env.original_fd,
                ssl_in_use=True,
            )
            sop._verify_connected_target(conn, cfg)
            self.assertEqual(len(env.sockets), 1)
            self.assertEqual(env.sockets[0].fd, env.dup_fds[0])
            env.assert_duplicates_closed()
            env.assert_original_open()

    # B. Neon negatives / fail closed -------------------------------------

    def test_normal_host_strict_dns_succeeds_and_link_local_backend_fails(self):
        cfg = self._normal_cfg()
        self.assertIs(cfg["neon_direct"], False)
        with _PeerEnv([(PUBLIC_IP, NORMAL_PORT)], (PUBLIC_IP, NORMAL_PORT)) as env:
            conn = _FakeConn(
                (NORMAL_DB, PUBLIC_IP, NORMAL_PORT),
                fd=env.original_fd,
                ssl_in_use=True,
            )
            sop._verify_connected_target(conn, cfg)
        with _PeerEnv([(PUBLIC_IP, NORMAL_PORT)], (PUBLIC_IP, NORMAL_PORT)) as env:
            conn = _FakeConn(
                (NORMAL_DB, LINK_LOCAL_CIDR, NORMAL_PORT),
                fd=env.original_fd,
                ssl_in_use=True,
            )
            with self.assertRaises(sop.OperatorError):
                sop._verify_connected_target(conn, cfg)
            env.assert_original_open()

    def test_pooler_endpoint_not_relaxed_for_link_local_backend(self):
        target = f"{NEON_POOLER_HOST}:{NEON_PORT}/{NEON_DB}"
        url = self._url(
            NEON_POOLER_HOST,
            NEON_PORT,
            NEON_DB,
            f"sslmode=verify-full&sslrootcert={quote(self.cert_plain, safe='/')}",
        )
        cfg = sop._validate_operator_url(url, target)
        self.assertIs(cfg["neon_direct"], False)
        with _PeerEnv([(PUBLIC_IP, NEON_PORT)], (PUBLIC_IP, NEON_PORT)) as env:
            conn = _FakeConn(
                (NEON_DB, LINK_LOCAL_CIDR, NEON_PORT),
                fd=env.original_fd,
                ssl_in_use=True,
            )
            with self.assertRaises(sop.OperatorError):
                sop._verify_connected_target(conn, cfg)
            env.assert_original_open()

    def test_neon_url_rejects_verify_ca_and_require(self):
        for sslmode in ("verify-ca", "require"):
            with self.subTest(sslmode=sslmode):
                url = self._url(
                    NEON_HOST,
                    NEON_PORT,
                    NEON_DB,
                    f"sslmode={sslmode}&sslrootcert={quote(self.cert_plain, safe='/')}",
                )
                with self.assertRaises(sop.OperatorError):
                    sop._validate_operator_url(url, NEON_TARGET)

    def test_url_rejects_missing_or_nonexistent_ca_path(self):
        missing = self._url(NEON_HOST, NEON_PORT, NEON_DB, "sslmode=verify-full")
        nonexistent = os.path.join(self.tmpdir, "missing+ca dir.pem")
        bad_path = self._url(
            NEON_HOST,
            NEON_PORT,
            NEON_DB,
            "sslmode=verify-full&sslrootcert=" + quote(nonexistent, safe=""),
        )
        for label, url in (("missing_option", missing), ("nonexistent", bad_path)):
            with self.subTest(case=label):
                with self.assertRaises(sop.OperatorError):
                    sop._validate_operator_url(url, NEON_TARGET)

    def test_url_rejects_duplicate_or_unknown_query_options(self):
        encoded = quote(self.cert_plain, safe="/")
        base = f"sslmode=verify-full&sslrootcert={encoded}"
        duplicate = self._url(
            NEON_HOST,
            NEON_PORT,
            NEON_DB,
            base + f"&sslrootcert={encoded}",
        )
        unknown = self._url(
            NEON_HOST,
            NEON_PORT,
            NEON_DB,
            base + "&application_name=synthetic",
        )
        for label, url in (("duplicate", duplicate), ("unknown", unknown)):
            with self.subTest(case=label):
                with self.assertRaises(sop.OperatorError):
                    sop._validate_operator_url(url, NEON_TARGET)

    def test_url_rejects_wrong_host_database_or_port(self):
        cert_q = f"sslmode=verify-full&sslrootcert={quote(self.cert_plain, safe='/')}"
        wrong_host = self._url(
            "ep-other-branch-654321.us-east-2.aws.neon.tech",
            NEON_PORT,
            NEON_DB,
            cert_q,
        )
        wrong_db = self._url(NEON_HOST, NEON_PORT, "otherdb", cert_q)
        wrong_port = self._url(NEON_HOST, NEON_PORT + 1, NEON_DB, cert_q)
        for label, url in (
            ("host", wrong_host),
            ("database", wrong_db),
            ("port", wrong_port),
        ):
            with self.subTest(field=label):
                with self.assertRaises(sop.OperatorError):
                    sop._validate_operator_url(url, NEON_TARGET)

    # C. sslrootcert encoding / libpq raw URI -----------------------------

    def test_sslrootcert_literal_plus_encoded_and_raw_plus_verified(self):
        cert = self.cert_plus
        encoded_url = self._url(
            NEON_HOST,
            NEON_PORT,
            NEON_DB,
            "sslmode=verify-full&sslrootcert=" + quote(cert, safe="/"),
        )
        raw_url = self._url(
            NEON_HOST,
            NEON_PORT,
            NEON_DB,
            "sslmode=verify-full&sslrootcert=" + cert,
        )
        self.assertIn("%2B", self._sslrootcert_raw(encoded_url))
        self.assertIn("+", self._sslrootcert_raw(raw_url))
        for label, url in (("encoded", encoded_url), ("raw", raw_url)):
            with self.subTest(encoding=label):
                cfg = sop._validate_operator_url(url, NEON_TARGET)
                self.assertEqual(cfg["sslrootcert"], cert)
                self.assertIs(cfg["neon_direct"], True)
                value = self._sslrootcert_raw(cfg["url"])
                self.assertIn("%2B", value)
                self.assertNotIn("+", value)
                self.assertEqual(
                    cfg["url"].split("?", 1)[0], url.split("?", 1)[0]
                )

    def test_sslrootcert_form_encoded_space_verified_and_rewritten_to_percent20(self):
        cert = self.cert_space
        url = self._url(
            NEON_HOST,
            NEON_PORT,
            NEON_DB,
            "sslmode=verify-full&" + urlencode({"sslrootcert": cert}),
        )
        self.assertIn("+", self._sslrootcert_raw(url))
        cfg = sop._validate_operator_url(url, NEON_TARGET)
        self.assertEqual(cfg["sslrootcert"], cert)
        value = self._sslrootcert_raw(cfg["url"])
        self.assertIn("%20", value)
        self.assertNotIn("+", value)
        self.assertNotEqual(cfg["url"], url)
        self.assertEqual(cfg["url"].split("?", 1)[0], url.split("?", 1)[0])

    def test_sslrootcert_combined_plus_and_space_nested_path(self):
        cert = self.cert_combined
        url = self._url(
            NEON_HOST,
            NEON_PORT,
            NEON_DB,
            "sslmode=verify-full&" + urlencode({"sslrootcert": cert}),
        )
        raw_value = self._sslrootcert_raw(url)
        self.assertIn("+", raw_value)
        self.assertIn("%2B", raw_value)
        cfg = sop._validate_operator_url(url, NEON_TARGET)
        self.assertEqual(cfg["sslrootcert"], cert)
        value = self._sslrootcert_raw(cfg["url"])
        self.assertIn("%20", value)
        self.assertIn("%2B", value)
        self.assertNotIn("+", value)
        self.assertNotEqual(cfg["url"], url)

    def test_url_rewrite_preserves_userinfo_other_query_bytes_and_order(self):
        raw_prefix = (
            "postgresql://op:sec%40ret+plus%2Fslash@db.example.test:5432/neondb?"
        )
        raw_ssl = "sslrootcert=" + quote_plus(self.cert_combined, safe="")
        raw_query = "channel_binding=require&" + raw_ssl + "&sslmode=verify-full"
        raw_url = raw_prefix + raw_query
        cfg = sop._validate_operator_url(raw_url, NORMAL_TARGET)
        self.assertEqual(cfg["host"], NORMAL_HOST)
        self.assertEqual(cfg["port"], NORMAL_PORT)
        self.assertEqual(cfg["database"], NORMAL_DB)
        self.assertEqual(cfg["sslmode"], "verify-full")
        self.assertEqual(cfg["sslrootcert"], self.cert_combined)
        self.assertIs(cfg["neon_direct"], False)
        self.assertTrue(
            cfg["url"].startswith(raw_prefix),
            "raw userinfo and query prefix bytes must be preserved",
        )
        new_segments = cfg["url"].split("?", 1)[1].split("&")
        self.assertEqual(len(new_segments), 3)
        self.assertEqual(new_segments[0], "channel_binding=require")
        self.assertEqual(new_segments[2], "sslmode=verify-full")
        self.assertTrue(new_segments[1].startswith("sslrootcert="))
        self.assertNotEqual(new_segments[1], raw_ssl)
        rewritten = new_segments[1].split("=", 1)[1]
        self.assertIn("%20", rewritten)
        self.assertNotIn("+", rewritten)

    def test_local_insecure_allowed_only_when_explicitly_enabled(self):
        local_url = "postgresql://op:secret@127.0.0.1:5432/postgres"
        with self.assertRaises(sop.OperatorError):
            sop._validate_operator_url(local_url, "127.0.0.1:5432/postgres")
        cfg = sop._validate_operator_url(
            local_url, "127.0.0.1:5432/postgres", True
        )
        self.assertIs(cfg["allow_local_insecure"], True)
        self.assertIs(cfg["neon_direct"], False)
        self.assertEqual(cfg["url"], local_url)
        conn = _FakeConnBase(
            ("postgres", LINK_LOCAL_CIDR, 5432), ssl_in_use=False
        )
        sop._verify_connected_target(conn, cfg)
        self.assertEqual(
            [sql for sql, _ in conn.statements], [EXPECTED_TARGET_SQL]
        )

    # B. Neon post-connect negatives --------------------------------------

    def test_neon_post_connect_ssl_in_use_false_fails(self):
        cfg = self._neon_cfg()
        with _PeerEnv([(PUBLIC_IP, NEON_PORT)], (PUBLIC_IP, NEON_PORT)) as env:
            conn = _FakeConn(
                (NEON_DB, LINK_LOCAL_CIDR, NEON_PORT),
                fd=env.original_fd,
                ssl_in_use=False,
            )
            with self.assertRaises(sop.OperatorError):
                sop._verify_connected_target(conn, cfg)
            env.assert_original_open()
            env.assert_duplicates_closed()

    def test_neon_post_connect_server_port_mismatch_fails(self):
        cfg = self._neon_cfg()
        with _PeerEnv([(PUBLIC_IP, NEON_PORT)], (PUBLIC_IP, NEON_PORT)) as env:
            conn = _FakeConn(
                (NEON_DB, LINK_LOCAL_CIDR, NEON_PORT + 1),
                fd=env.original_fd,
                ssl_in_use=True,
            )
            with self.assertRaises(sop.OperatorError):
                sop._verify_connected_target(conn, cfg)
            env.assert_original_open()

    def test_neon_post_connect_non_link_local_backend_mismatch_fails(self):
        cfg = self._neon_cfg()
        with _PeerEnv([(PUBLIC_IP, NEON_PORT)], (PUBLIC_IP, NEON_PORT)) as env:
            conn = _FakeConn(
                (NEON_DB, NON_LINK_LOCAL_IP, NEON_PORT),
                fd=env.original_fd,
                ssl_in_use=True,
            )
            with self.assertRaises(sop.OperatorError):
                sop._verify_connected_target(conn, cfg)
            env.assert_original_open()

    def test_neon_post_connect_peer_address_mismatch_fails(self):
        cfg = self._neon_cfg()
        with _PeerEnv([(PUBLIC_IP, NEON_PORT)], (OTHER_IP, NEON_PORT)) as env:
            conn = _FakeConn(
                (NEON_DB, LINK_LOCAL_CIDR, NEON_PORT),
                fd=env.original_fd,
                ssl_in_use=True,
            )
            with self.assertRaises(sop.OperatorError):
                sop._verify_connected_target(conn, cfg)
            self.assertEqual(len(env.dup_fds), 1)
            self.assertEqual(env.sockets[0].fd, env.dup_fds[0])
            env.assert_duplicates_closed()
            env.assert_original_open()

    def test_neon_post_connect_peer_port_mismatch_fails(self):
        cfg = self._neon_cfg()
        with _PeerEnv([(PUBLIC_IP, NEON_PORT)], (PUBLIC_IP, NEON_PORT + 1)) as env:
            conn = _FakeConn(
                (NEON_DB, LINK_LOCAL_CIDR, NEON_PORT),
                fd=env.original_fd,
                ssl_in_use=True,
            )
            with self.assertRaises(sop.OperatorError):
                sop._verify_connected_target(conn, cfg)
            self.assertEqual(len(env.dup_fds), 1)
            self.assertEqual(env.sockets[0].fd, env.dup_fds[0])
            env.assert_duplicates_closed()
            env.assert_original_open()

    def test_neon_post_connect_dns_failure_fails(self):
        cfg = self._neon_cfg()
        with self.subTest(case="getaddrinfo_error"):
            with _PeerEnv(
                [], (PUBLIC_IP, NEON_PORT),
                dns_error=socket.gaierror("synthetic DNS failure"),
            ) as env:
                conn = _FakeConn(
                    (NEON_DB, LINK_LOCAL_CIDR, NEON_PORT),
                    fd=env.original_fd,
                    ssl_in_use=True,
                )
                with self.assertRaises(sop.OperatorError):
                    sop._verify_connected_target(conn, cfg)
                env.assert_original_open()
        with self.subTest(case="empty_dns_result"):
            with _PeerEnv([], (PUBLIC_IP, NEON_PORT)) as env:
                conn = _FakeConn(
                    (NEON_DB, LINK_LOCAL_CIDR, NEON_PORT),
                    fd=env.original_fd,
                    ssl_in_use=True,
                )
                with self.assertRaises(sop.OperatorError):
                    sop._verify_connected_target(conn, cfg)
                env.assert_original_open()

    def test_neon_post_connect_missing_fileno_and_dup_failure_fail_closed(self):
        cfg = self._neon_cfg()
        with self.subTest(case="missing_fileno"):
            with _PeerEnv([(PUBLIC_IP, NEON_PORT)], (PUBLIC_IP, NEON_PORT)) as env:
                conn = _FakeConnBase(
                    (NEON_DB, LINK_LOCAL_CIDR, NEON_PORT), ssl_in_use=True
                )
                with self.assertRaises(sop.OperatorError):
                    sop._verify_connected_target(conn, cfg)
                self.assertEqual(env.dup_calls, [])
                self.assertEqual(env.sockets, [])
                env.assert_original_open()
        with self.subTest(case="dup_failure"):
            with _PeerEnv(
                [(PUBLIC_IP, NEON_PORT)], (PUBLIC_IP, NEON_PORT),
                dup_error=OSError("synthetic dup failure"),
            ) as env:
                conn = _FakeConn(
                    (NEON_DB, LINK_LOCAL_CIDR, NEON_PORT),
                    fd=env.original_fd,
                    ssl_in_use=True,
                )
                with self.assertRaises(sop.OperatorError):
                    sop._verify_connected_target(conn, cfg)
                self.assertEqual(env.dup_calls, [env.original_fd])
                self.assertEqual(env.dup_fds, [])
                self.assertEqual(env.sockets, [])
                env.assert_original_open()

    def test_neon_peer_socket_errors_close_duplicate_and_keep_original(self):
        cfg = self._neon_cfg()
        with self.subTest(case="socket_constructor_failure"):
            with _PeerEnv(
                [(PUBLIC_IP, NEON_PORT)], (PUBLIC_IP, NEON_PORT),
                socket_init_error=OSError("synthetic socket init failure"),
            ) as env:
                conn = _FakeConn(
                    (NEON_DB, LINK_LOCAL_CIDR, NEON_PORT),
                    fd=env.original_fd,
                    ssl_in_use=True,
                )
                with self.assertRaises(sop.OperatorError):
                    sop._verify_connected_target(conn, cfg)
                self.assertEqual(len(env.dup_fds), 1)
                env.assert_duplicates_closed()
                env.assert_original_open()
        with self.subTest(case="getpeername_failure"):
            with _PeerEnv(
                [(PUBLIC_IP, NEON_PORT)], (PUBLIC_IP, NEON_PORT),
                peer_error=OSError("synthetic getpeername failure"),
            ) as env:
                conn = _FakeConn(
                    (NEON_DB, LINK_LOCAL_CIDR, NEON_PORT),
                    fd=env.original_fd,
                    ssl_in_use=True,
                )
                with self.assertRaises(sop.OperatorError):
                    sop._verify_connected_target(conn, cfg)
                self.assertEqual(len(env.dup_fds), 1)
                self.assertEqual(len(env.sockets), 1)
                self.assertTrue(env.sockets[0].closed)
                env.assert_duplicates_closed()
                env.assert_original_open()

    # D. Helpers / portability / connection wrapper -----------------------

    def test_address_matches_parses_cidr_and_handles_dns_failure(self):
        entries = [
            (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, "",
             (PUBLIC_IP, NORMAL_PORT)),
            (socket.AF_INET6, socket.SOCK_STREAM, socket.IPPROTO_TCP, "",
             (PUBLIC_IP6, NORMAL_PORT, 0, 0)),
        ]
        with mock.patch("socket.getaddrinfo", return_value=entries):
            self.assertTrue(sop._address_matches(NORMAL_HOST, NORMAL_PORT, PUBLIC_IP))
            self.assertTrue(
                sop._address_matches(NORMAL_HOST, NORMAL_PORT, PUBLIC_IP + "/32")
            )
            self.assertTrue(sop._address_matches(NORMAL_HOST, NORMAL_PORT, PUBLIC_IP6))
            self.assertTrue(
                sop._address_matches(NORMAL_HOST, NORMAL_PORT, PUBLIC_IP6 + "/128")
            )
            self.assertFalse(
                sop._address_matches(NORMAL_HOST, NORMAL_PORT, LINK_LOCAL_CIDR)
            )
            self.assertFalse(
                sop._address_matches(NORMAL_HOST, NORMAL_PORT, "not-an-ip")
            )
        with mock.patch(
            "socket.getaddrinfo",
            side_effect=socket.gaierror("synthetic DNS failure"),
        ):
            self.assertFalse(
                sop._address_matches(NORMAL_HOST, NORMAL_PORT, PUBLIC_IP)
            )

    def test_conn_for_uses_rewritten_url_and_closes_on_verify_failure(self):
        cert = self.cert_combined
        raw_url = self._url(
            NORMAL_HOST,
            NORMAL_PORT,
            NORMAL_DB,
            "sslmode=verify-full&" + urlencode({"sslrootcert": cert}),
        )
        expected_url = sop._validate_operator_url(raw_url, NORMAL_TARGET)["url"]
        self.assertNotEqual(expected_url, raw_url)
        self.assertIn("%20", expected_url)
        self.assertIn("%2B", expected_url)
        fake_conn = _FakeConnBase(
            ("otherdb", PUBLIC_IP, NORMAL_PORT), ssl_in_use=True
        )
        connect_calls = []

        def fake_connect(*args, **kwargs):
            connect_calls.append((args, kwargs))
            return fake_conn

        fake_pg = types.ModuleType("psycopg2")
        fake_pg.connect = fake_connect
        with mock.patch.dict(
            os.environ,
            {ENV_DB: raw_url, ENV_TARGET: NORMAL_TARGET},
            clear=True,
        ), mock.patch.dict(sys.modules, {"psycopg2": fake_pg}):
            with self.assertRaises(sop.OperatorError):
                sop._conn_for(None)
        self.assertEqual(len(connect_calls), 1)
        args, kwargs = connect_calls[0]
        passed_url = args[0] if args else kwargs.get("dsn")
        self.assertEqual(passed_url, expected_url)
        self.assertEqual(kwargs.get("connect_timeout"), 10)
        self.assertTrue(fake_conn.closed)
        self.assertEqual(
            [sql for sql, _ in fake_conn.statements], [EXPECTED_TARGET_SQL]
        )

    @unittest.skipIf(_parse_dsn is None, "psycopg2.extensions.parse_dsn unavailable")
    def test_libpq_parse_dsn_raw_uri_exact_cert_and_identity(self):
        userinfo = "op:sec%40ret+plus%2Fslash"
        expected_password = "sec@ret+plus/slash"
        cases = [
            (
                "raw_literal_plus",
                self.cert_plus,
                self._url(
                    NEON_HOST,
                    NEON_PORT,
                    NEON_DB,
                    "sslmode=verify-full&sslrootcert=" + self.cert_plus,
                    userinfo=userinfo,
                ),
            ),
            (
                "form_encoded_space",
                self.cert_space,
                self._url(
                    NEON_HOST,
                    NEON_PORT,
                    NEON_DB,
                    "sslmode=verify-full&"
                    + urlencode({"sslrootcert": self.cert_space}),
                    userinfo=userinfo,
                ),
            ),
            (
                "combined_nested_form",
                self.cert_combined,
                self._url(
                    NEON_HOST,
                    NEON_PORT,
                    NEON_DB,
                    "channel_binding=require&"
                    + urlencode({"sslrootcert": self.cert_combined})
                    + "&sslmode=verify-full",
                    userinfo=userinfo,
                ),
            ),
        ]
        for label, cert, raw_url in cases:
            with self.subTest(case=label):
                cfg = sop._validate_operator_url(raw_url, NEON_TARGET)
                parsed = _parse_dsn(cfg["url"])
                self.assertEqual(parsed["sslrootcert"], cert)
                self.assertEqual(parsed["dbname"], NEON_DB)
                self.assertEqual(parsed["user"], "op")
                self.assertEqual(parsed["password"], expected_password)
                self.assertEqual(parsed["sslmode"], "verify-full")
                self.assertEqual(parsed.get("host"), NEON_HOST)
                self.assertEqual(str(parsed.get("port")), str(NEON_PORT))
                if "channel_binding" in parsed:
                    self.assertEqual(parsed["channel_binding"], "require")


if __name__ == "__main__":
    unittest.main(verbosity=2)
