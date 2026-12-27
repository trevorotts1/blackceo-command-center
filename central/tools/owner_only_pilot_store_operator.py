#!/usr/bin/env python3
"""OFF-BY-DEFAULT operator rotation/revocation for the owner-only pilot store.

Not called by serving code. Mutations refuse unless
OWNER_ONLY_PILOT_OPERATOR_ENABLED=1 and use the separate elevated
OWNER_ONLY_PILOT_OPERATOR_DATABASE_URL.

Integration-1347 fixes:
  * rotation rejects expired/not-yet-valid authorization before insert;
  * duplicate/revoked state digest replay is refused (no implicit un-revoke);
  * every operation locks the live installation + observation row in one transaction
    and verifies active registration, epoch, release, state digest, fresh
    observation and unexpired authorization;
  * legacy blind refresh is retired; refresh_from_decision consumes a single-use signed
    authoritative observation decision (owner_only_pilot_observation_decision.py);
    stale/expired/revoked rows cannot be restamped and revocation cannot be cleared;
  * revoke remains an explicit operator action on the current row.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import time
from datetime import datetime
from urllib.parse import quote, unquote, unquote_plus, urlsplit, urlunsplit

import owner_only_pilot_observation_decision as observation_decision

ENV_ENABLE = "OWNER_ONLY_PILOT_OPERATOR_ENABLED"
ENV_DB = "OWNER_ONLY_PILOT_OPERATOR_DATABASE_URL"
ENV_EXPECTED_TARGET = "OWNER_ONLY_PILOT_OPERATOR_EXPECTED_TARGET"
ENV_ALLOW_LOCAL_INSECURE = "OWNER_ONLY_PILOT_OPERATOR_ALLOW_LOCAL_INSECURE"
FRESH_SECONDS = 300
MAX_AUTH_WINDOW = 86400
STATE_SCHEMA = "ats.owner-only-pilot-media-runtime-state.v1"
AUTH_SCHEMA = "ats.owner-only-pilot-media-owner-authorization.v1"


class OperatorError(ValueError):
    pass


def _need(cond, message):
    if not cond:
        raise OperatorError(message)


def enabled(env=None):
    env = os.environ if env is None else env
    return env.get(ENV_ENABLE) == "1"


def _require_enabled():
    if not enabled():
        raise OperatorError(
            "off by default: set OWNER_ONLY_PILOT_OPERATOR_ENABLED=1 explicitly before "
            "rotating, refreshing or revoking an owner-only pilot store row")


def canonical_bytes(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False,
                      separators=(",", ":"), allow_nan=False).encode("utf-8")


def parse_iso(value):
    _need(isinstance(value, str) and value, "timestamp is missing")
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise OperatorError("invalid ISO timestamp: " + str(value)) from None
    _need(parsed.tzinfo is not None, "timestamp needs a timezone")
    return parsed.timestamp()


def _epoch(value):
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, datetime):
        return value.timestamp()
    if isinstance(value, str):
        try:
            return float(value)
        except ValueError:
            return parse_iso(value)
    raise OperatorError("unrecognized timestamp value")


def state_digests(state_bytes):
    raw = bytes(state_bytes)
    try:
        state = json.loads(raw.decode("utf-8"))
    except Exception:
        raise OperatorError("state file is not valid UTF-8 JSON") from None
    _need(isinstance(state, dict), "state file must be a JSON object")
    unsigned = {k: v for k, v in state.items() if k not in ("operatorSignature", "revocation")}
    return (hashlib.sha256(canonical_bytes(unsigned)).hexdigest(),
            hashlib.sha256(raw).hexdigest())


def verify_operator_signature(state_bytes, operator_public_key_pem):
    from cryptography.hazmat.primitives.serialization import load_pem_public_key, Encoding, PublicFormat
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    try:
        state = json.loads(bytes(state_bytes).decode("utf-8"))
    except Exception:
        raise OperatorError("state is not valid JSON") from None
    sig = state.get("operatorSignature") if isinstance(state, dict) else None
    _need(isinstance(sig, dict) and sig.get("algorithm") == "Ed25519", "operatorSignature is missing/not Ed25519")
    try:
        key = load_pem_public_key(operator_public_key_pem.encode("ascii"))
    except Exception:
        raise OperatorError("operator public key could not be parsed") from None
    _need(isinstance(key, Ed25519PublicKey), "operator public key is not Ed25519")
    der = key.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo)
    _need(sig.get("keyId") == hashlib.sha256(der).hexdigest(), "operator signature keyId mismatch")
    try:
        sig_bytes = base64.b64decode(sig.get("signature", "").encode("ascii"), validate=True)
    except Exception:
        raise OperatorError("operator signature is not valid base64") from None
    _need(len(sig_bytes) == 64, "operator signature is not 64 bytes")
    unsigned = {k: v for k, v in state.items() if k not in ("operatorSignature", "revocation")}
    try:
        key.verify(sig_bytes, canonical_bytes(unsigned))
    except Exception:
        raise OperatorError("operator signature does not verify") from None
    return True


def validate_authorization_window(state, now_epoch):
    auth = state.get("authorization") if isinstance(state, dict) else None
    _need(isinstance(auth, dict), "state authorization is missing")
    issued = parse_iso(auth.get("issuedAt"))
    expires = parse_iso(auth.get("expiresAt"))
    _need(issued <= now_epoch < expires, "authorization is expired or not yet valid")
    _need(0 < expires - issued <= MAX_AUTH_WINDOW, "authorization window is out of range")
    return issued, expires


def validate_state_for_installation(state_bytes, installation_id, installation_epoch,
                                    active_release_digest, now_epoch):
    raw = bytes(state_bytes)
    try:
        state = json.loads(raw.decode("utf-8"))
    except Exception:
        raise OperatorError("state file is not valid UTF-8 JSON") from None
    _need(state.get("schema") == STATE_SCHEMA, "state schema is not recognized")
    auth = state.get("authorization") or {}
    _need(auth.get("schema") == AUTH_SCHEMA, "state authorization schema is not recognized")
    scope = auth.get("scope") or {}
    _need(scope.get("installationId") == installation_id, "state installationId differs")
    _need(scope.get("installationEpoch") == installation_epoch, "state installationEpoch differs")
    _need(scope.get("activeReleaseDigest") == active_release_digest, "state activeReleaseDigest differs")
    issued, expires = validate_authorization_window(state, now_epoch)
    state_sha, file_sha = state_digests(raw)
    return {"state_sha256": state_sha, "state_file_sha256": file_sha,
            "issued_epoch": issued, "expires_epoch": expires,
            "issued_at": auth.get("issuedAt"), "expires_at": auth.get("expiresAt"),
            "operator_key_id": (state.get("operatorSignature") or {}).get("keyId")}


# Every mutation holds a row lock in one transaction. The restricted operator role
# has no direct UPDATE grant on installations, so the lock goes through the
# SECURITY DEFINER helper (row locking otherwise requires an UPDATE privilege).
LOCK_INSTALLATION_SQL = (
    "SELECT id, epoch, release_hash AS release, active "
    "FROM owner_only_pilot_lock_installation(%s)"
)
CURRENT_SQL = (
    "SELECT o.installation_epoch, o.active_release_digest, o.state_sha256, o.revoked, "
    " o.observed_at, o.fresh_until, s.state_sha256, s.state_file_sha256, s.state_bytes, "
    " s.authorization_expires_at, s.issued_at, s.operator_key_id, s.installation_epoch, "
    " s.active_release_digest "
    "FROM owner_only_pilot_observation o "
    "JOIN owner_only_pilot_state s ON s.installation_id=o.installation_id "
    " AND s.installation_epoch=o.installation_epoch "
    " AND s.active_release_digest=o.active_release_digest "
    " AND s.state_sha256=o.state_sha256 "
    "WHERE o.installation_id=%s FOR UPDATE OF o"
)
STATE_COUNT_SQL = "SELECT count(*)::int FROM owner_only_pilot_state WHERE installation_id=%s"
STATE_EXISTS_SQL = "SELECT 1 FROM owner_only_pilot_state WHERE installation_id=%s AND state_sha256=%s LIMIT 1"
INSERT_STATE_SQL = (
    "INSERT INTO owner_only_pilot_state "
    "(installation_id, installation_epoch, active_release_digest, state_sha256, state_file_sha256, "
    " state_bytes, authorization_expires_at, issued_at, operator_key_id) "
    "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING installation_id"
)
UPSERT_OBS_SQL = (
    "INSERT INTO owner_only_pilot_observation "
    "(installation_id, installation_epoch, active_release_digest, state_sha256, revoked, "
    " observed_at, fresh_until, revoked_at, reason) "
    "VALUES (%s,%s,%s,%s,false,to_timestamp(%s),to_timestamp(%s),NULL,NULL) "
    "ON CONFLICT (installation_id) DO UPDATE SET "
    " installation_epoch=EXCLUDED.installation_epoch, active_release_digest=EXCLUDED.active_release_digest, "
    " state_sha256=EXCLUDED.state_sha256, revoked=false, observed_at=EXCLUDED.observed_at, "
    " fresh_until=EXCLUDED.fresh_until, revoked_at=NULL, reason=NULL "
    "RETURNING installation_id"
)
REVOKE_SQL = (
    "UPDATE owner_only_pilot_observation SET revoked=true, revoked_at=to_timestamp(%s), "
    " reason=%s, observed_at=to_timestamp(%s), fresh_until=to_timestamp(%s) "
    "WHERE installation_id=%s RETURNING installation_id"
)


DB_NOW_SQL = "SELECT extract(epoch from now())::float8"
STATE_HISTORY_SQL = (
    "SELECT state_sha256, state_bytes FROM owner_only_pilot_state "
    "WHERE installation_id=%s ORDER BY issued_at,state_sha256"
)
ROLE_PREFLIGHT_SQL = (
    "SELECT current_user, r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls, "
    "COALESCE((SELECT array_agg(g.rolname ORDER BY g.rolname) FROM pg_auth_members am "
    "JOIN pg_roles g ON g.oid=am.roleid JOIN pg_roles u ON u.oid=am.member "
    "WHERE u.rolname=current_user), ARRAY[]::text[]), "
    "has_schema_privilege(current_user,'public','USAGE'), has_schema_privilege(current_user,'public','CREATE'), "
    "has_table_privilege(current_user,'owner_only_pilot_state','SELECT'), "
    "has_table_privilege(current_user,'owner_only_pilot_state','INSERT'), "
    "has_table_privilege(current_user,'owner_only_pilot_state','UPDATE'), "
    "has_table_privilege(current_user,'owner_only_pilot_state','DELETE'), "
    "has_table_privilege(current_user,'owner_only_pilot_observation','SELECT'), "
    "has_table_privilege(current_user,'owner_only_pilot_observation','INSERT'), "
    "has_table_privilege(current_user,'owner_only_pilot_observation','UPDATE'), "
    "has_table_privilege(current_user,'owner_only_pilot_observation','DELETE'), "
    "has_table_privilege(current_user,'installations','UPDATE'), "
    "has_table_privilege(current_user,'installations','DELETE'), "
    "has_function_privilege(current_user,'owner_only_pilot_lock_installation(text)','EXECUTE'), "
    "has_function_privilege(current_user,'owner_only_pilot_runtime_read(text,bigint,text)','EXECUTE'), "
    "has_table_privilege(current_user,'owner_only_pilot_observation_decision','SELECT'), "
    "has_table_privilege(current_user,'owner_only_pilot_observation_decision','INSERT'), "
    "has_table_privilege(current_user,'owner_only_pilot_observation_decision','DELETE') "
    "FROM pg_roles r WHERE r.rolname=current_user"
)
PREFLIGHT_NAMES = ["role", "rolsuper", "rolcreatedb", "rolcreaterole", "rolreplication", "rolbypassrls",
                   "groups", "usage_public", "create_public", "state_select", "state_insert",
                   "state_update", "state_delete", "obs_select", "obs_insert", "obs_update", "obs_delete",
                   "inst_update", "inst_delete", "lock_exec", "read_exec",
                   "ledger_select", "ledger_insert", "ledger_delete"]



class _CursorAdapter:
    """psycopg2 cursor adapter that maps one row tuple to a dict by column names."""
    def __init__(self, cur, names):
        self.cur = cur
        self.names = names
    def fetchone(self):
        row = self.cur.fetchone()
        return None if row is None else dict(zip(self.names, row))


def _dictrow(cur, names):
    return _CursorAdapter(cur, names)


def _rows_to_dicts(cur, names):
    return [dict(zip(names, row)) for row in cur.fetchall()]


CUR_NAMES = ["obs_epoch", "obs_release", "obs_sha", "revoked", "observed_at", "fresh_until",
             "state_sha", "state_file_sha", "state_bytes", "authorization_expires_at",
             "issued_at", "operator_key_id", "state_epoch", "state_release"]
INST_NAMES = ["id", "epoch", "release", "active"]


def _lock_installation(cur, installation_id):
    cur.execute(LOCK_INSTALLATION_SQL, (installation_id,))
    rec = _dictrow(cur, INST_NAMES).fetchone()
    _need(rec is not None, "installation does not exist")
    return rec


def _read_current(cur, installation_id):
    cur.execute(CURRENT_SQL, (installation_id,))
    return _dictrow(cur, CUR_NAMES).fetchone()


def _db_now(cur):
    cur.execute(DB_NOW_SQL)
    row = cur.fetchone()
    _need(row is not None, "database clock unavailable")
    return float(row[0])


def _assert_operator_role(cur):
    cur.execute(ROLE_PREFLIGHT_SQL)
    row = cur.fetchone()
    _need(row is not None, "operator role preflight: current role is not visible")
    rec = dict(zip(PREFLIGHT_NAMES, row))
    _need(rec["role"] == "ats_owner_only_operator_login",
          "operator role preflight: current_user is not ats_owner_only_operator_login")
    for k in ("rolsuper", "rolcreatedb", "rolcreaterole", "rolreplication", "rolbypassrls"):
        _need(rec[k] is False, "operator role preflight: privileged role attribute " + k)
    _need(set(rec["groups"] or []) == {"ats_owner_only_operator"},
          "operator role preflight: unexpected role memberships")
    for k in ("usage_public", "state_select", "state_insert", "obs_select", "obs_insert",
              "obs_update", "lock_exec", "ledger_select", "ledger_insert"):
        _need(rec[k] is True, "operator role preflight: required privilege missing " + k)
    for k in ("create_public", "state_update", "state_delete", "obs_delete", "inst_update",
              "inst_delete", "read_exec", "ledger_delete"):
        _need(rec[k] is False, "operator role preflight: dangerous privilege present " + k)
    return rec


def _check_current(row, reg, installation_id, now_epoch, operator_public_key_pem,
                   require_unrevoked):
    """Verify the locked current observation AND its immutable state evidence."""
    _need(row is not None, "no current owner-only observation for installation")
    _need(str(reg["id"]) == str(installation_id), "locked installation mismatch")
    _need(reg["active"] is True, "installation is inactive")
    _need(row["obs_epoch"] == reg["epoch"] and row["obs_release"] == reg["release"],
          "observation epoch/release differs from current installation")
    _need(row["state_epoch"] == reg["epoch"] and row["state_release"] == reg["release"],
          "state epoch/release differs from current installation")
    _need(row["obs_sha"] == row["state_sha"], "observation state digest differs from evidence row")
    if require_unrevoked:
        _need(row["revoked"] is False, "current observation is revoked")
    observed = _epoch(row["observed_at"])
    fresh = _epoch(row["fresh_until"])
    _need(observed <= now_epoch + FRESH_SECONDS and fresh > now_epoch,
          "current observation is stale or in the future")
    state_sha, file_sha = state_digests(row["state_bytes"])
    _need(state_sha == row["state_sha"], "current state canonical digest mismatch")
    _need(file_sha == row["state_file_sha"], "current state file digest mismatch")
    verify_operator_signature(row["state_bytes"], operator_public_key_pem)
    try:
        auth = json.loads(bytes(row["state_bytes"]).decode("utf-8")).get("authorization", {})
        auth_issued = parse_iso(auth.get("issuedAt"))
        auth_expires = parse_iso(auth.get("expiresAt"))
    except Exception:
        raise OperatorError("current state authorization window is invalid") from None
    _need(auth_issued <= now_epoch < auth_expires, "current state authorization is expired or not yet valid")
    _need(_epoch(row["authorization_expires_at"]) == auth_expires, "authorization_expires_at column mismatch")
    return row


def _parse_expected_target(value):
    _need(isinstance(value, str) and value and "/" in value,
          "OWNER_ONLY_PILOT_OPERATOR_EXPECTED_TARGET must be host:port/dbname")
    try:
        u = urlsplit("postgresql://" + value)
    except Exception:
        raise OperatorError("invalid OWNER_ONLY_PILOT_OPERATOR_EXPECTED_TARGET") from None
    port = u.port
    db = u.path.lstrip("/")
    _need(u.hostname and port is not None and db and "/" not in db and not u.query and not u.fragment
          and not u.username and not u.password, "invalid OWNER_ONLY_PILOT_OPERATOR_EXPECTED_TARGET")
    return u.hostname, int(port), db


def _is_neon_direct_host(host):
    if not isinstance(host, str) or host != host.strip():
        return False
    name = host.lower()
    if name.endswith("."):
        name = name[:-1]
    if not name.endswith(".neon.tech") or len(name) <= len(".neon.tech"):
        return False
    import re
    labels = name.split(".")
    if not re.fullmatch(r"ep-[a-z0-9-]*[a-z0-9]", labels[0]):
        return False
    if any(not label or any(ch.isspace() for ch in label) for label in labels):
        return False
    for label in labels:
        if (label in ("pooler", "-pooler") or label.endswith("-pooler")
                or label.startswith("pooler-") or "-pooler-" in label):
            return False
    return True


def _is_existing_file(path):
    if not isinstance(path, str) or not path:
        return False
    try:
        return os.path.isfile(path)
    except Exception:
        return False


def _raw_query_items(query):
    items = []
    if not query:
        return items
    for segment in query.split("&"):
        if segment == "":
            continue
        if "=" in segment:
            raw_key, raw_value = segment.split("=", 1)
        else:
            raw_key, raw_value = segment, ""
        items.append((raw_key, raw_value, segment))
    return items


def _validate_operator_url(url, expected_target, allow_local_insecure=False):
    _need(isinstance(url, str) and url.strip() == url and url, "operator database URL is missing")
    p = urlsplit(url)
    _need(p.scheme in ("postgres", "postgresql") and p.hostname and p.username is not None
          and p.password is not None and not p.fragment,
          "operator URL must be a password-bearing postgres URL")
    port = p.port or 5432
    db = p.path.lstrip("/")
    _need(db and p.path == "/" + db, "operator URL database path is missing")
    eh, ep, ed = _parse_expected_target(expected_target)
    _need(p.hostname.lower() == eh.lower() and port == ep and db == ed,
          "operator URL target does not equal OWNER_ONLY_PILOT_OPERATOR_EXPECTED_TARGET")
    items = _raw_query_items(p.query)
    qd = {}
    for raw_key, raw_value, _segment in items:
        key = unquote_plus(raw_key)
        _need(key not in qd, "duplicate operator URL option")
        qd[key] = raw_value
    _need(set(qd) <= {"sslmode", "sslrootcert", "channel_binding"},
          "operator URL may only carry sslmode, sslrootcert and channel_binding")
    local = bool(allow_local_insecure) and p.hostname in ("127.0.0.1", "localhost", "::1")
    neon_direct = _is_neon_direct_host(p.hostname)
    sslmode = unquote_plus(qd["sslmode"]) if "sslmode" in qd else None
    selected_cert = None
    if "sslrootcert" in qd:
        raw_cert = qd["sslrootcert"]
        literal_plus_path = unquote(raw_cert)
        form_space_path = unquote_plus(raw_cert)
        if literal_plus_path != form_space_path and _is_existing_file(literal_plus_path) and _is_existing_file(form_space_path):
            raise OperatorError("ambiguous sslrootcert path, encode plus as %2B and space as %20")
        if _is_existing_file(literal_plus_path):
            selected_cert = literal_plus_path
        elif _is_existing_file(form_space_path):
            selected_cert = form_space_path
    if not local:
        if neon_direct:
            _need(sslmode == "verify-full",
                  "Neon direct operator URL must set sslmode=verify-full")
        else:
            _need(sslmode in ("verify-full", "verify-ca"),
                  "operator URL must set sslmode=verify-full or verify-ca")
        _need(selected_cert is not None,
              "operator URL requires an existing sslrootcert path")
    rewritten_url = url
    if selected_cert is not None and "sslrootcert" in qd:
        encoded_cert = quote(selected_cert, safe="/")
        parts = []
        for raw_key, _raw_value, segment in items:
            if unquote_plus(raw_key) == "sslrootcert":
                parts.append(raw_key + "=" + encoded_cert)
            else:
                parts.append(segment)
        rewritten_url = urlunsplit(
            (p.scheme, p.netloc, p.path, "&".join(parts), p.fragment))
    return {"url": rewritten_url, "host": p.hostname, "port": port, "database": db,
            "allow_local_insecure": local, "neon_direct": neon_direct,
            "sslmode": sslmode, "sslrootcert": selected_cert}


def _operator_connection_config(env=None):
    env = os.environ if env is None else env
    url = env.get(ENV_DB)
    _need(isinstance(url, str) and url.strip(), "OWNER_ONLY_PILOT_OPERATOR_DATABASE_URL is required to apply")
    expected = env.get(ENV_EXPECTED_TARGET)
    _need(isinstance(expected, str) and expected and expected.strip() == expected,
          "OWNER_ONLY_PILOT_OPERATOR_EXPECTED_TARGET is required to pin the operator connection")
    allow = env.get(ENV_ALLOW_LOCAL_INSECURE) == "1"
    return _validate_operator_url(url.strip(), expected, allow)


def _parse_ip(value):
    import ipaddress
    if value is None:
        return None
    try:
        text = str(value).strip()
    except Exception:
        return None
    if not text:
        return None
    if "%" in text:
        text = text.split("%", 1)[0]
    try:
        if "/" in text:
            return ipaddress.ip_interface(text).ip
        return ipaddress.ip_address(text)
    except Exception:
        return None


def _resolve_host_endpoints(host, port):
    import socket
    candidates = []
    for kwargs in ({"type": socket.SOCK_STREAM}, {}):
        try:
            infos = socket.getaddrinfo(host, port, **kwargs)
        except Exception:
            infos = None
        if infos:
            candidates = list(infos)
            break
    endpoints = []
    for info in candidates:
        try:
            sockaddr = info[4]
            ip = _parse_ip(sockaddr[0])
            if ip is None:
                continue
            got_port = int(sockaddr[1]) if len(sockaddr) > 1 and sockaddr[1] is not None else int(port)
        except Exception:
            continue
        if (ip.compressed, got_port) not in {(e[0].compressed, e[1]) for e in endpoints}:
            endpoints.append((ip, got_port))
    return endpoints


def _address_matches(host, port, actual):
    got = _parse_ip(actual)
    if got is None:
        return False
    try:
        endpoints = _resolve_host_endpoints(host, port)
    except Exception:
        return False
    return any(got.compressed == ip.compressed for ip, _ in endpoints)


def _live_socket_peer(conn):
    import socket
    dup_fd = None
    sock = None
    try:
        fd = conn.fileno()
        if isinstance(fd, bool) or not isinstance(fd, int) or fd < 0:
            raise OSError("invalid operator connection file descriptor")
        dup_fd = os.dup(fd)
        if isinstance(dup_fd, bool) or not isinstance(dup_fd, int) or dup_fd < 0:
            raise OSError("could not duplicate operator connection file descriptor")
        sock = socket.socket(fileno=dup_fd)
        peer = sock.getpeername()
    except Exception:
        raise OperatorError("operator connection peer could not be verified") from None
    finally:
        if sock is not None:
            try:
                sock.close()
            except Exception:
                pass
        elif dup_fd is not None:
            try:
                os.close(dup_fd)
            except Exception:
                pass
    if not isinstance(peer, tuple) or len(peer) < 2:
        raise OperatorError("operator connection peer could not be verified")
    peer_ip = _parse_ip(peer[0])
    peer_port = peer[1]
    if peer_ip is None or isinstance(peer_port, bool) or not isinstance(peer_port, int):
        raise OperatorError("operator connection peer could not be verified")
    return peer_ip, peer_port


def _tls_in_use(conn):
    try:
        info = getattr(conn, "info", None)
        if info is None:
            return False
        return bool(getattr(info, "ssl_in_use", False))
    except Exception:
        return False


def _port_matches(value, expected):
    try:
        return value is not None and int(value) == expected
    except Exception:
        return False


def _verify_connected_target(conn, cfg):
    with conn.cursor() as cur:
        cur.execute("SELECT current_database(), inet_server_addr()::text, inet_server_port()")
        row = cur.fetchone()
    _need(row is not None, "operator connection target could not be read")
    _need(row[0] == cfg["database"], "operator connection database differs from pinned target")
    neon_direct = bool(cfg.get("neon_direct")) or _is_neon_direct_host(cfg.get("host"))
    if cfg.get("allow_local_insecure") and not neon_direct:
        return
    if neon_direct:
        _need(_tls_in_use(conn), "operator connection is not TLS")
        if "sslmode" in cfg:
            _need(cfg.get("sslmode") == "verify-full",
                  "Neon direct operator connection requires sslmode=verify-full")
        if "sslrootcert" in cfg:
            _need(_is_existing_file(cfg.get("sslrootcert")),
                  "Neon direct operator connection requires an existing sslrootcert CA path")
        _need(_port_matches(row[2], cfg["port"]), "operator server port differs from pinned target")
        endpoints = _resolve_host_endpoints(cfg.get("host"), cfg["port"])
        _need(bool(endpoints), "operator server address differs from pinned target")
        actual_ip = _parse_ip(row[1])
        _need(actual_ip is not None, "operator server address differs from pinned target")
        resolved_ips = {ip.compressed for ip, _ in endpoints}
        if actual_ip.compressed not in resolved_ips:
            _need(actual_ip.is_link_local, "operator server address differs from pinned target")
        peer_ip, peer_port = _live_socket_peer(conn)
        _need(peer_port == cfg["port"], "operator connection peer differs from pinned target")
        _need(any(peer_ip.compressed == ip.compressed and peer_port == ep_port
                  for ip, ep_port in endpoints),
              "operator connection peer differs from pinned target")
        return
    _need(row[1] is not None and _address_matches(cfg["host"], cfg["port"], row[1]),
          "operator server address differs from pinned target")
    _need(_port_matches(row[2], cfg["port"]), "operator server port differs from pinned target")
    _need(_tls_in_use(conn), "operator connection is not TLS")


def _conn_for(conn):
    if conn is not None:
        return conn, False
    cfg = _operator_connection_config()
    try:
        import psycopg2
    except Exception:
        raise OperatorError("psycopg2 is required to apply operator commands") from None
    try:
        conn = psycopg2.connect(cfg["url"], connect_timeout=10)
    except Exception:
        raise OperatorError("operator database connection failed") from None
    try:
        _verify_connected_target(conn, cfg)
    except Exception:
        conn.close()
        raise
    return conn, True


def rotate(conn=None, now_epoch=None, operator_public_key_pem=None, state_bytes=None):
    """Atomic operator rotation: lock current identity, verify, insert NEW state only."""
    _require_enabled()
    now = float(time.time() if now_epoch is None else now_epoch)
    _need(operator_public_key_pem is not None and state_bytes is not None,
          "operator public key and state bytes are required")
    verify_operator_signature(state_bytes, operator_public_key_pem)
    state = json.loads(bytes(state_bytes).decode("utf-8"))
    scope = state["authorization"]["scope"]
    installation_id = scope["installationId"]
    installation_epoch = scope["installationEpoch"]
    release = scope["activeReleaseDigest"]
    validate_authorization_window(state, now)  # expiry/not-yet-valid before any insert
    own = conn is None
    conn, own = _conn_for(conn)
    try:
        with conn.cursor() as cur:
            _assert_operator_role(cur)
            reg = _lock_installation(cur, installation_id)
            _need(reg["active"] is True, "installation is inactive")
            _need(reg["epoch"] == installation_epoch and reg["release"] == release,
                  "state epoch/release differs from locked installation")
            current = _read_current(cur, installation_id)
            if current is not None:
                _check_current(current, reg, installation_id, now, operator_public_key_pem,
                               require_unrevoked=False)
                _need(float(validate_authorization_window(state, now)[0]) >=
                      parse_iso(json.loads(bytes(current["state_bytes"]).decode("utf-8"))
                                ["authorization"]["issuedAt"]),
                      "old state replay: new state authorization predates current state")
            else:
                cur.execute(STATE_COUNT_SQL, (installation_id,))
                count = cur.fetchone()[0]
                _need(count == 0, "state evidence exists without a current observation; refuse restore")
            cur.execute(STATE_EXISTS_SQL, (installation_id, state_sha := state_digests(state_bytes)[0]))
            _need(cur.fetchone() is None,
                  "state digest already exists (replay/revoked state cannot be restored)")
            digests = state_digests(state_bytes)
            _need(digests[0] == state_sha, "state digest changed during rotation")
            cur.execute(INSERT_STATE_SQL, (installation_id, installation_epoch, release,
                                            state_sha, digests[1], bytes(state_bytes),
                                            state["authorization"]["expiresAt"],
                                            state["authorization"]["issuedAt"],
                                            state["operatorSignature"]["keyId"]))
            inserted = cur.fetchone()
            _need(inserted is not None, "state insert did not create a new row")
            cur.execute(UPSERT_OBS_SQL, (installation_id, installation_epoch, release,
                                          state_sha, now, now + FRESH_SECONDS))
            _need(cur.fetchone() is not None, "observation upsert failed")
        conn.commit()
        return {"ok": True, "action": "rotate", "installationId": installation_id,
                "stateSha256": state_sha, "observedAt": now, "freshUntil": now + FRESH_SECONDS}
    except Exception:
        try: conn.rollback()
        except Exception: pass
        raise
    finally:
        if own: conn.close()


def refresh(*args, **kwargs):
    """Retired legacy blind refresh — unavailability is intentional.

    No observed_at/fresh_until write path exists without a consumed, signed
    authoritative observation decision; use refresh_from_decision / CLI refresh-decision.
    """
    raise OperatorError(
        "legacy blind refresh is retired; use refresh_from_decision with a fresh signed "
        "authoritative observation decision (CLI: refresh-decision)")


def refresh_from_decision(conn=None, now_epoch=None, authority_public_key_pem=None,
                          operator_public_key_pem=None, decision_bytes=None):
    """Decision-bound refresh via the shared operator connection, pin, and preflight."""
    own = conn is None
    conn, own = _conn_for(conn)
    try:
        with conn.cursor() as cur:
            _assert_operator_role(cur)
        return observation_decision.refresh_from_decision(
            conn=conn, now_epoch=now_epoch,
            authority_public_key_pem=authority_public_key_pem,
            operator_public_key_pem=operator_public_key_pem,
            decision_bytes=decision_bytes)
    except Exception:
        try: conn.rollback()
        except Exception: pass
        raise
    finally:
        if own: conn.close()


def revoke(conn=None, now_epoch=None, installation_id=None, reason=None):
    _require_enabled()
    now = float(time.time() if now_epoch is None else now_epoch)
    _need(installation_id and isinstance(reason, str) and reason.strip(),
          "installation id and reason required")
    conn, own = _conn_for(conn)
    try:
        with conn.cursor() as cur:
            _assert_operator_role(cur)
            _lock_installation(cur, installation_id)
            cur.execute(REVOKE_SQL, (now, reason.strip(), now, now + FRESH_SECONDS, installation_id))
            _need(cur.fetchone() is not None, "revocation matched no observation row")
        conn.commit()
        return {"ok": True, "action": "revoke", "installationId": installation_id,
                "reason": reason.strip()}
    except Exception:
        try: conn.rollback()
        except Exception: pass
        raise
    finally:
        if own: conn.close()


def recover(conn=None, operator_public_key_pem=None, state_bytes=None):
    """Recovery path after a stale/missing observation, expired prior auth or epoch change.

    Strict rotate/refresh are unchanged. Recovery still locks the active current
    installation and requires a DISTINCT fresh authorization whose scope matches
    its epoch/release; it never reads the previous state as authority. Prior states
    stay immutable/inert; existing digests and re-used authorization fingerprints are
    refused. authorizationRef names the stable original owner approval (it may repeat on
    renewal); per-issuance identity is the signed authorization fingerprint + newer issuedAt.
    """
    _require_enabled()
    _need(operator_public_key_pem is not None and state_bytes is not None,
          "operator public key and state bytes are required")
    verify_operator_signature(state_bytes, operator_public_key_pem)
    state = json.loads(bytes(state_bytes).decode("utf-8"))
    auth = state.get("authorization") or {}
    scope = auth.get("scope") or {}
    installation_id = scope.get("installationId")
    installation_epoch = scope.get("installationEpoch")
    release = scope.get("activeReleaseDigest")
    _need(isinstance(installation_id, str) and installation_id,
          "state scope installationId is missing")
    issuance_id = auth.get("issuanceId")
    _need(isinstance(issuance_id, str) and len(issuance_id) == 64
          and all(c in "0123456789abcdef" for c in issuance_id),
          "state authorization.issuanceId must be a lowercase 64-hex value")
    own = conn is None
    conn, own = _conn_for(conn)
    try:
        with conn.cursor() as cur:
            _assert_operator_role(cur)
            now = _db_now(cur)
            validation = validate_state_for_installation(
                state_bytes, installation_id, installation_epoch, release, now)
            issued, expires = validation["issued_epoch"], validation["expires_epoch"]
            reg = _lock_installation(cur, installation_id)
            _need(reg["active"] is True, "installation is inactive")
            _need(reg["epoch"] == installation_epoch and reg["release"] == release,
                  "recovery state epoch/release differs from locked active installation")
            cur.execute(STATE_COUNT_SQL, (installation_id,))
            count_row = cur.fetchone()
            _need(count_row is not None and int(count_row[0]) > 0,
                  "no prior owner-only state evidence; use rotate for initial install")
            digests = (validation["state_sha256"], validation["state_file_sha256"])
            state_sha = digests[0]
            cur.execute(STATE_EXISTS_SQL, (installation_id, state_sha))
            _need(cur.fetchone() is None,
                  "state digest already exists (replay/revoked/superseded state cannot be restored)")
            cur.execute(STATE_HISTORY_SQL, (installation_id,))
            prior = cur.fetchall()
            _need(len(prior) > 0, "no prior owner-only state evidence for recovery")
            # authorizationRef is the immutable original owner approval and is expected
            # to repeat on renewal. Per-issuance identity is the signed
            # authorization.issuanceId (derived by the issuer from the fresh verified
            # context), plus the full signed-authorization fingerprint and strict
            # issuedAt check. Identical digest / fingerprint / issuanceId are replays.
            new_auth_sha = hashlib.sha256(canonical_bytes(auth)).hexdigest()
            prior_issuance_ids = set()
            prior_legacy_fingerprints = set()
            newest_issued = -1.0
            for _, old_bytes in prior:
                try:
                    old = json.loads(bytes(old_bytes).decode("utf-8"))
                except Exception:
                    raise OperatorError("prior state evidence is invalid") from None
                old_auth = old.get("authorization") or {}
                old_auth_sha = hashlib.sha256(canonical_bytes(old_auth)).hexdigest()
                newest_issued = max(newest_issued, parse_iso(old_auth.get("issuedAt")))
                _need(old_auth_sha != new_auth_sha,
                      "recovery authorization is not distinct from prior state")
                old_iid = old_auth.get("issuanceId")
                if isinstance(old_iid, str) and old_iid:
                    prior_issuance_ids.add(old_iid)
                else:
                    prior_legacy_fingerprints.add(old_auth_sha)
            _need(issuance_id not in prior_issuance_ids,
                  "recovery authorization issuanceId was already used")
            _need(issuance_id not in prior_legacy_fingerprints,
                  "recovery authorization issuanceId matches a legacy authorization fingerprint")
            _need(issued > newest_issued,
                  "recovery authorization is not strictly newer than every prior state")
            cur.execute(INSERT_STATE_SQL, (installation_id, installation_epoch, release,
                                            state_sha, digests[1], bytes(state_bytes),
                                            auth["expiresAt"], auth["issuedAt"],
                                            state["operatorSignature"]["keyId"]))
            _need(cur.fetchone() is not None, "recovery state insert did not create a new row")
            cur.execute(UPSERT_OBS_SQL, (installation_id, installation_epoch, release,
                                          state_sha, now, now + FRESH_SECONDS))
            _need(cur.fetchone() is not None, "recovery observation upsert failed")
        conn.commit()
        return {"ok": True, "action": "recover", "installationId": installation_id,
                "stateSha256": state_sha, "observedAt": now, "freshUntil": now + FRESH_SECONDS}
    except Exception:
        try: conn.rollback()
        except Exception: pass
        raise
    finally:
        if own: conn.close()


def disable(conn=None, now_epoch=None, installation_id=None, reason=None):
    """Non-destructive disable: revoke observation only; immutable states untouched."""
    out = revoke(conn=conn, now_epoch=now_epoch, installation_id=installation_id, reason=reason)
    return {**out, "action": "disable"}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="command")
    rot = sub.add_parser("rotate")
    rot.add_argument("--state-file", required=True)
    rot.add_argument("--operator-public-key", required=True)
    rot.add_argument("--apply", action="store_true")
    rf = sub.add_parser("refresh-decision")
    rf.add_argument("--decision", required=True)
    rf.add_argument("--authority-public-key", required=True)
    rf.add_argument("--operator-public-key", required=True)
    rf.add_argument("--apply", action="store_true")
    rv = sub.add_parser("revoke")
    rv.add_argument("--installation-id", required=True)
    rv.add_argument("--reason", required=True)
    rv.add_argument("--apply", action="store_true")
    rc = sub.add_parser("recover")
    rc.add_argument("--state-file", required=True)
    rc.add_argument("--operator-public-key", required=True)
    rc.add_argument("--apply", action="store_true")
    dis = sub.add_parser("disable")
    dis.add_argument("--installation-id", required=True)
    dis.add_argument("--reason", required=True)
    dis.add_argument("--apply", action="store_true")
    args = ap.parse_args(argv)
    try:
        if args.command == "rotate":
            raw = open(args.state_file, "rb").read()
            pub = open(args.operator_public_key, "r", encoding="utf-8").read()
            state = json.loads(raw)
            sc = state["authorization"]["scope"]
            now = time.time()
            validate_authorization_window(state, now)
            verify_operator_signature(raw, pub)
            print(json.dumps({"command": "rotate", "installationId": sc["installationId"],
                              "stateSha256": state_digests(raw)[0], "apply": bool(args.apply)}, sort_keys=True))
            if args.apply:
                rotate(None, now_epoch=now, operator_public_key_pem=pub, state_bytes=raw)
            return 0
        if args.command == "refresh-decision":
            raw = open(args.decision, "rb").read()
            authority = open(args.authority_public_key, "r", encoding="utf-8").read()
            pub = open(args.operator_public_key, "r", encoding="utf-8").read()
            decision = json.loads(raw)
            key_id = observation_decision.verify_decision_signature(decision, authority)
            observation_decision.validate_decision(decision, time.time())
            print(json.dumps({"command": "refresh-decision",
                              "installationId": decision.get("installationId"),
                              "decisionSha256": observation_decision.decision_sha256(decision),
                              "authorityKeyId": key_id, "apply": bool(args.apply)}, sort_keys=True))
            if args.apply:
                out = refresh_from_decision(None, now_epoch=time.time(),
                                            authority_public_key_pem=authority,
                                            operator_public_key_pem=pub,
                                            decision_bytes=raw)
                print(json.dumps(out, sort_keys=True))
            return 0
        if args.command == "revoke":
            print(json.dumps({"command": "revoke", "installationId": args.installation_id,
                              "reason": args.reason, "apply": bool(args.apply)}, sort_keys=True))
            if args.apply:
                revoke(None, now_epoch=time.time(), installation_id=args.installation_id,
                       reason=args.reason)
            return 0
        if args.command == "recover":
            raw = open(args.state_file, "rb").read()
            pub = open(args.operator_public_key, "r", encoding="utf-8").read()
            state = json.loads(raw)
            sc = state["authorization"]["scope"]
            print(json.dumps({"command": "recover", "installationId": sc["installationId"],
                              "stateSha256": state_digests(raw)[0], "apply": bool(args.apply)}, sort_keys=True))
            if args.apply:
                recover(None, operator_public_key_pem=pub, state_bytes=raw)
            return 0
        if args.command == "disable":
            print(json.dumps({"command": "disable", "installationId": args.installation_id,
                              "reason": args.reason, "apply": bool(args.apply)}, sort_keys=True))
            if args.apply:
                disable(None, now_epoch=time.time(), installation_id=args.installation_id,
                        reason=args.reason)
            return 0
        ap.print_help(); return 2
    except (OperatorError, observation_decision.DecisionError) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, sort_keys=True))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
