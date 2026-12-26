#!/usr/bin/env python3
"""SWARM-1415 item 2 — operator-side observation refresh from a newly verified
authoritative decision (owner-only pilot store, review-only delta).

Gap filled: the existing prototype refresh() only bumps observed_at/fresh_until for
a still-fresh observation (a self-restamp, no new authority). This module adds
refresh_from_decision(): the operator must present a fresh, signed
ats.owner-only-pilot-media-observation-decision.v1 binding installation, epoch,
release, state digest and expiry; it is single-use (ledger) and only public keys
are used at runtime (no private signing keys). It never writes state evidence,
never changes authorization/epoch/release, and never clears revocation.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import time
from datetime import datetime

SCHEMA = 'ats.owner-only-pilot-media-observation-decision.v1'
ENV_ENABLE = 'OWNER_ONLY_PILOT_OPERATOR_ENABLED'
ENV_DB = 'OWNER_ONLY_PILOT_OPERATOR_DATABASE_URL'
MAX_DECISION_WINDOW = 300.0
FRESH_SECONDS = 300.0
HEX64 = re.compile(r'^[0-9a-f]{64}$')
REQUIRED = frozenset({'schema', 'installationId', 'installationEpoch', 'activeReleaseDigest',
                      'stateSha256', 'revoked', 'checkedAt', 'expiresAt', 'decisionSignature'})
OPTIONAL = frozenset({'issuanceId', 'source'})


class DecisionError(ValueError):
    pass


def _need(cond, message):
    if not cond:
        raise DecisionError(message)


def canonical_bytes(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False,
                      separators=(',', ':'), allow_nan=False).encode('utf-8')


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def parse_iso(value):
    _need(isinstance(value, str) and value, 'timestamp is missing')
    try:
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        raise DecisionError('invalid ISO timestamp: ' + str(value)) from None
    _need(parsed.tzinfo is not None, 'timestamp needs a timezone')
    return parsed.timestamp()


def signed_payload(decision):
    """Canonical signed content: the decision object without decisionSignature."""
    _need(isinstance(decision, dict), 'decision must be a JSON object')
    return {k: v for k, v in decision.items() if k != 'decisionSignature'}


def decision_sha256(decision):
    return sha256_hex(canonical_bytes(signed_payload(decision)))


def _authority_key(authority_public_key_pem):
    from cryptography.hazmat.primitives.serialization import load_pem_public_key, Encoding, PublicFormat
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    try:
        key = load_pem_public_key(authority_public_key_pem.encode('ascii'))
    except Exception:
        raise DecisionError('authority public key could not be parsed') from None
    _need(isinstance(key, Ed25519PublicKey), 'authority public key is not Ed25519')
    der = key.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo)
    return key, sha256_hex(der)


def verify_decision_signature(decision, authority_public_key_pem):
    """Verify the Ed25519 authority signature on the canonical decision payload."""
    key, key_id = _authority_key(authority_public_key_pem)
    sig = decision.get('decisionSignature')
    _need(isinstance(sig, dict) and set(sig) == {'algorithm', 'keyId', 'signature'},
          'decisionSignature is missing or has unexpected fields')
    _need(sig.get('algorithm') == 'Ed25519', 'decisionSignature algorithm is not Ed25519')
    _need(sig.get('keyId') == key_id, 'decision signature keyId mismatch (unknown authority)')
    try:
        sig_bytes = base64.b64decode(sig.get('signature', '').encode('ascii'), validate=True)
    except Exception:
        raise DecisionError('decision signature is not valid base64') from None
    _need(len(sig_bytes) == 64, 'decision signature is not 64 bytes')
    try:
        key.verify(sig_bytes, canonical_bytes(signed_payload(decision)))
    except Exception:
        raise DecisionError('decision signature does not verify') from None
    return key_id


def validate_decision(decision, now_epoch):
    """Structural + time-window checks (call verify_decision_signature first)."""
    _need(isinstance(decision, dict), 'decision must be a JSON object')
    keys = set(decision)
    missing = REQUIRED - keys
    _need(not missing, 'decision missing fields: ' + ','.join(sorted(missing)))
    extra = keys - (REQUIRED | OPTIONAL)
    _need(not extra, 'decision has unknown fields: ' + ','.join(sorted(extra)))
    _need(decision.get('schema') == SCHEMA, 'decision schema is not recognized')
    _need(isinstance(decision.get('installationId'), str) and
          0 < len(decision['installationId'].strip()) <= 200 and
          decision['installationId'] == decision['installationId'].strip(),
          'decision installationId is invalid')
    epoch = decision.get('installationEpoch')
    _need(isinstance(epoch, int) and not isinstance(epoch, bool) and epoch > 0,
          'decision installationEpoch must be a positive integer')
    _need(isinstance(decision.get('activeReleaseDigest'), str) and
          HEX64.fullmatch(decision['activeReleaseDigest']), 'decision activeReleaseDigest is invalid')
    _need(isinstance(decision.get('stateSha256'), str) and
          HEX64.fullmatch(decision['stateSha256']), 'decision stateSha256 is invalid')
    _need(isinstance(decision.get('revoked'), bool), 'decision revoked must be boolean')
    checked = parse_iso(decision.get('checkedAt'))
    expires = parse_iso(decision.get('expiresAt'))
    _need(0 < expires - checked <= MAX_DECISION_WINDOW,
          'decision validity window must be (0, 300] seconds')
    _need(checked <= now_epoch < expires, 'decision is stale or not yet valid')
    _need(now_epoch - checked <= MAX_DECISION_WINDOW, 'decision observation is stale')
    if 'issuanceId' in decision:
        _need(isinstance(decision['issuanceId'], str) and HEX64.fullmatch(decision['issuanceId']),
              'decision issuanceId is invalid')
    if 'source' in decision:
        _need(isinstance(decision['source'], str) and 0 < len(decision['source']) <= 120,
              'decision source is invalid')
    return {'checkedEpoch': checked, 'expiresEpoch': expires}


# --------------------------------------------------------------------------- #
# Database apply (operator connection only; never the runtime reader role)       #
# --------------------------------------------------------------------------- #
LOCK_SQL = (
    'SELECT id, epoch, release_hash AS release, active '
    'FROM owner_only_pilot_lock_installation(%s)'
)
CURRENT_SQL = (
    'SELECT o.installation_epoch, o.active_release_digest, o.state_sha256, o.revoked, '
    ' o.observed_at, o.fresh_until, s.state_sha256, s.state_file_sha256, s.state_bytes, '
    ' s.authorization_expires_at, s.issued_at, s.operator_key_id, s.installation_epoch, '
    ' s.active_release_digest '
    'FROM owner_only_pilot_observation o '
    'JOIN owner_only_pilot_state s ON s.installation_id=o.installation_id '
    ' AND s.installation_epoch=o.installation_epoch '
    ' AND s.active_release_digest=o.active_release_digest '
    ' AND s.state_sha256=o.state_sha256 '
    'WHERE o.installation_id=%s FOR UPDATE OF o'
)
CUR_NAMES = ['obs_epoch', 'obs_release', 'obs_sha', 'revoked', 'observed_at', 'fresh_until',
             'state_sha', 'state_file_sha', 'state_bytes', 'authorization_expires_at',
             'issued_at', 'operator_key_id', 'state_epoch', 'state_release']
INST_NAMES = ['id', 'epoch', 'release', 'active']
INSERT_DECISION_SQL = (
    'INSERT INTO owner_only_pilot_observation_decision '
    '(decision_sha256, installation_id, installation_epoch, active_release_digest, state_sha256, '
    ' revoked, checked_at, expires_at, authority_key_id) '
    'VALUES (%s,%s,%s,%s,%s,%s,to_timestamp(%s),to_timestamp(%s),%s) '
    'ON CONFLICT (decision_sha256) DO NOTHING RETURNING decision_sha256'
)
UPDATE_OBS_SQL = (
    'UPDATE owner_only_pilot_observation SET observed_at=to_timestamp(%s), fresh_until=to_timestamp(%s) '
    'WHERE installation_id=%s AND installation_epoch=%s AND active_release_digest=%s '
    ' AND state_sha256=%s AND revoked=false '
    ' RETURNING installation_id'
)


def _row_dict(cur, names):
    row = cur.fetchone()
    return None if row is None else dict(zip(names, row))


def _epoch(value):
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, datetime):
        return value.timestamp()
    if isinstance(value, str):
        try:
            return float(value)
        except ValueError:
            pass
        try:
            return datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()
        except ValueError:
            pass
    raise DecisionError('invalid epoch value')


def state_digests(state_bytes):
    raw = bytes(state_bytes)
    try:
        state = json.loads(raw.decode('utf-8'))
    except Exception:
        raise DecisionError('state evidence is not valid UTF-8 JSON') from None
    _need(isinstance(state, dict), 'state evidence must be a JSON object')
    unsigned = {k: v for k, v in state.items() if k not in ('operatorSignature', 'revocation')}
    return sha256_hex(canonical_bytes(unsigned)), sha256_hex(raw)


def verify_state_signature(state_bytes, operator_public_key_pem):
    from cryptography.hazmat.primitives.serialization import load_pem_public_key, Encoding, PublicFormat
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    try:
        state = json.loads(bytes(state_bytes).decode('utf-8'))
    except Exception:
        raise DecisionError('state evidence is not valid JSON') from None
    sig = state.get('operatorSignature') if isinstance(state, dict) else None
    _need(isinstance(sig, dict) and sig.get('algorithm') == 'Ed25519',
          'state operatorSignature is missing/not Ed25519')
    try:
        key = load_pem_public_key(operator_public_key_pem.encode('ascii'))
    except Exception:
        raise DecisionError('operator public key could not be parsed') from None
    _need(isinstance(key, Ed25519PublicKey), 'operator public key is not Ed25519')
    der = key.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo)
    _need(sig.get('keyId') == sha256_hex(der), 'operator signature keyId mismatch')
    try:
        sig_bytes = base64.b64decode(sig.get('signature', '').encode('ascii'), validate=True)
    except Exception:
        raise DecisionError('operator signature is not valid base64') from None
    _need(len(sig_bytes) == 64, 'operator signature is not 64 bytes')
    unsigned = {k: v for k, v in state.items() if k not in ('operatorSignature', 'revocation')}
    try:
        key.verify(sig_bytes, canonical_bytes(unsigned))
    except Exception:
        raise DecisionError('operator signature does not verify') from None
    return True


def _require_enabled():
    _need(os.environ.get(ENV_ENABLE) == '1',
          'off by default: set OWNER_ONLY_PILOT_OPERATOR_ENABLED=1 explicitly before refreshing')


def _conn_for(conn):
    if conn is not None:
        return conn, False
    import owner_only_pilot_store_operator as _operator
    return _operator._conn_for(None)


def _check_current(row, reg, installation_id, now_epoch, operator_public_key_pem):
    _need(row is not None, 'no current owner-only observation for installation')
    _need(str(reg['id']) == str(installation_id), 'locked installation mismatch')
    _need(reg['active'] is True, 'installation is inactive')
    _need(row['obs_epoch'] == reg['epoch'] and row['obs_release'] == reg['release'],
          'observation epoch/release differs from current installation')
    _need(row['state_epoch'] == reg['epoch'] and row['state_release'] == reg['release'],
          'state epoch/release differs from current installation')
    _need(row['obs_sha'] == row['state_sha'], 'observation state digest differs from evidence row')
    _need(row['revoked'] is False, 'current observation is revoked; refresh cannot clear revocation')
    state_sha, file_sha = state_digests(row['state_bytes'])
    _need(state_sha == row['state_sha'], 'current state canonical digest mismatch')
    _need(file_sha == row['state_file_sha'], 'current state file digest mismatch')
    verify_state_signature(row['state_bytes'], operator_public_key_pem)
    try:
        state = json.loads(bytes(row['state_bytes']).decode('utf-8'))
        auth = state.get('authorization') or {}
        issued = parse_iso(auth.get('issuedAt'))
        expires = parse_iso(auth.get('expiresAt'))
    except Exception:
        raise DecisionError('current state authorization window is invalid') from None
    _need(issued <= now_epoch < expires, 'current state authorization is expired or not yet valid')
    _need(_epoch(row['authorization_expires_at']) == expires, 'authorization_expires_at column mismatch')
    return state


def refresh_from_decision(conn=None, now_epoch=None, authority_public_key_pem=None,
                          operator_public_key_pem=None, decision_bytes=None):
    """Apply one fresh, signed authoritative observation decision to the current row.

    Returns a JSON-ready summary. Raises DecisionError on any refusal (after rollback)."""
    _require_enabled()
    now = float(time.time() if now_epoch is None else now_epoch)
    _need(authority_public_key_pem is not None and operator_public_key_pem is not None,
          'authority public key and operator public key are required')
    _need(decision_bytes is not None, 'decision document is required')
    try:
        decision = json.loads(bytes(decision_bytes).decode('utf-8'))
    except Exception:
        raise DecisionError('decision is not valid UTF-8 JSON') from None
    key_id = verify_decision_signature(decision, authority_public_key_pem)
    window = validate_decision(decision, now)
    _need(decision.get('revoked') is False,
          'a revoked decision cannot refresh; use the explicit revoke path')
    installation_id = decision['installationId']
    d_sha = decision_sha256(decision)
    import owner_only_pilot_store_operator as _operator
    own = conn is None
    conn, own = _conn_for(conn)
    try:
        with conn.cursor() as cur:
            _operator._assert_operator_role(cur)
            cur.execute(LOCK_SQL, (installation_id,))
            reg = _row_dict(cur, INST_NAMES)
            _need(reg is not None, 'installation does not exist')
            _need(reg['active'] is True, 'installation is inactive')
            _need(reg['epoch'] == decision['installationEpoch'] and
                  reg['release'] == decision['activeReleaseDigest'],
                  'decision epoch/release differs from locked installation')
            cur.execute(CURRENT_SQL, (installation_id,))
            row = _row_dict(cur, CUR_NAMES)
            state = _check_current(row, reg, installation_id, now, operator_public_key_pem)
            _need(row['state_sha'] == decision['stateSha256'],
                  'decision stateSha256 differs from current state evidence (unknown/stale state)')
            if 'issuanceId' in decision:
                _need((state.get('authorization') or {}).get('issuanceId') == decision['issuanceId'],
                      'decision issuanceId differs from current state authorization')
            cur.execute(INSERT_DECISION_SQL,
                        (d_sha, installation_id, decision['installationEpoch'],
                         decision['activeReleaseDigest'], decision['stateSha256'],
                         False, window['checkedEpoch'], window['expiresEpoch'], key_id))
            inserted = cur.fetchone()
            _need(inserted is not None,
                  'decision was already consumed (replay/self-restamp refused)')
            fresh_until = min(now + FRESH_SECONDS, window['expiresEpoch'])
            _need(fresh_until > now, 'decision expiry does not leave a fresh window')
            cur.execute(UPDATE_OBS_SQL,
                        (now, fresh_until, installation_id, row['state_epoch'],
                         row['state_release'], row['state_sha']))
            _need(cur.fetchone() is not None, 'refresh matched no current observation row')
        conn.commit()
        return {'ok': True, 'action': 'refresh_from_decision', 'installationId': installation_id,
                'stateSha256': row['state_sha'], 'decisionSha256': d_sha,
                'authorityKeyId': key_id, 'observedAt': now, 'freshUntil': fresh_until}
    except Exception:
        try:
            conn.rollback()
        except Exception:
            pass
        raise
    finally:
        if own:
            conn.close()


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest='command')
    rf = sub.add_parser('refresh-decision',
                        help='refresh the observation layer from a fresh signed authoritative decision')
    rf.add_argument('--decision', required=True)
    rf.add_argument('--authority-public-key', required=True)
    rf.add_argument('--operator-public-key', required=True)
    rf.add_argument('--apply', action='store_true')
    args = ap.parse_args(argv)
    try:
        if args.command == 'refresh-decision':
            raw = open(args.decision, 'rb').read()
            authority = open(args.authority_public_key, 'r', encoding='utf-8').read()
            operator = open(args.operator_public_key, 'r', encoding='utf-8').read()
            decision = json.loads(raw)
            key_id = verify_decision_signature(decision, authority)
            validate_decision(decision, time.time())
            print(json.dumps({'command': 'refresh-decision',
                              'installationId': decision.get('installationId'),
                              'decisionSha256': decision_sha256(decision),
                              'authorityKeyId': key_id, 'apply': bool(args.apply)}, sort_keys=True))
            if args.apply:
                out = refresh_from_decision(now_epoch=time.time(),
                                            authority_public_key_pem=authority,
                                            operator_public_key_pem=operator,
                                            decision_bytes=raw)
                print(json.dumps(out, sort_keys=True))
            return 0
        ap.print_help()
        return 2
    except DecisionError as exc:
        print(json.dumps({'ok': False, 'error': str(exc)}, sort_keys=True))
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
