#!/usr/bin/env python3
"""One real observation of the owner-only pilot, signed and applied. Operator side only.

Reads the central database now (installation row, current observation, current state),
signs exactly what it read with the authority key using the existing issuer, and applies
it through the existing single-use refresh_from_decision. A decision lasts at most 300 s,
so run it again while guides should play. Any refusal exits non-zero: stop the loop and
the guides go dark on their own.

Without --apply it reads and prints what it would sign; no private key is opened.
Env: the OWNER_ONLY_PILOT_OPERATOR_* settings of owner_only_pilot_store_operator.py.
"""
from __future__ import annotations

import argparse
import json
import os
import stat
import time

import owner_only_pilot_observation_decision as od
import owner_only_pilot_observation_issuer as issuer
import owner_only_pilot_store_operator as operator

MAX_CLOCK_DIFFERENCE = 60.0


def _private_key(path):
    info = os.lstat(path)
    operator._need(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
                   'authority private key must be a regular file readable by its owner only')
    with open(path, encoding='ascii') as handle:
        return handle.read()


def _read(conn, installation_id, release_digest, operator_pem):
    """The real read. Returns (state_bytes, observation, database time)."""
    with conn.cursor() as cur:
        operator._assert_operator_role(cur)
        now = operator._db_now(cur)
        operator._need(abs(time.time() - now) <= MAX_CLOCK_DIFFERENCE,
                       'this machine clock and the database clock differ by more than 60 seconds')
        reg = operator._lock_installation(cur, installation_id)
        operator._need(reg['release'] == release_digest, 'installation is registered to another release')
        row = operator._read_current(cur, installation_id)
    # Refuses: inactive, other epoch or release, revoked, changed or expired state.
    od._check_current(row, reg, installation_id, now, operator_pem)
    observation = {'revocation': {
        'revoked': row['revoked'], 'installationEpoch': reg['epoch'],
        'activeReleaseDigest': reg['release'], 'checkedAt': issuer._iso(now)}}
    return bytes(row['state_bytes']), observation, now


def observe(installation_id, release_digest, operator_pem, authority_public_pem=None,
            authority_private_key_path=None, apply=False, conn=None):
    operator._require_enabled()
    conn, own = operator._conn_for(conn)
    try:
        try:
            state_bytes, observation, now = _read(conn, installation_id, release_digest, operator_pem)
        finally:
            conn.rollback()  # releases the row locks before signing
        state_sha = od.state_digests(state_bytes)[0]
        if not apply:
            return {'ok': True, 'dryRun': True, 'wouldSign': {
                'installationId': installation_id, 'stateSha256': state_sha, **observation['revocation']}}
        operator._need(authority_public_pem and authority_private_key_path,
                       '--authority-public-key and --authority-private-key are required with --apply')
        decision = issuer.build_decision(state_bytes, observation, _private_key(authority_private_key_path),
                                         now, operator_public_key_pem=operator_pem)
        # Refuses a private key that is not the pinned authority.
        od.verify_decision_signature(decision, authority_public_pem)
        return operator.refresh_from_decision(
            conn=conn, now_epoch=now, authority_public_key_pem=authority_public_pem,
            operator_public_key_pem=operator_pem,
            decision_bytes=od.canonical_bytes(decision))
    finally:
        if own:
            conn.close()


def main(argv=None, conn=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--installation-id', required=True)
    ap.add_argument('--release-digest', required=True, help='sha256 of the signed release being served')
    ap.add_argument('--operator-public-key', required=True)
    ap.add_argument('--authority-public-key')
    ap.add_argument('--authority-private-key')
    ap.add_argument('--apply', action='store_true')
    # argparse would quote a mistyped value, which may be an address or a key.
    ap.error = lambda message: ap.exit(2, 'Refused: bad command line, see --help\n')
    a = ap.parse_args(argv)
    try:
        def text(path):
            if path is None:
                return None
            with open(path, encoding='ascii') as handle:
                return handle.read()
        print(json.dumps(observe(a.installation_id, a.release_digest, text(a.operator_public_key),
                                 text(a.authority_public_key), a.authority_private_key, a.apply, conn),
                         sort_keys=True))
        return 0
    except (operator.OperatorError, od.DecisionError, issuer.IssueError) as exc:
        print(json.dumps({'ok': False, 'error': str(exc)}, sort_keys=True))
        return 2
    except OSError as exc:
        # str(exc) quotes the path typed, which may be a key pasted in the wrong place: name the flag.
        flag = next((k for k, v in vars(a).items() if v and v == exc.filename), None)
        error = type(exc).__name__ + (': cannot read --' + flag.replace('_', '-') if flag else '')
        print(json.dumps({'ok': False, 'error': error}, sort_keys=True))
        return 2
    except Exception as exc:
        print(json.dumps({'ok': False, 'error': type(exc).__name__}, sort_keys=True))
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
