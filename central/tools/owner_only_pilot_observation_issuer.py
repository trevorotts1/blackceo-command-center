#!/usr/bin/env python3
"""SWARM-1415 item 2 follow-up — the authority-side observation decision issuer.

Completes the missing *real* issuer for the observation-decision contract: turns a
fresh, verified, authoritative nonrevocation observation into the signed
ats.owner-only-pilot-media-observation-decision.v1 document consumed by
owner_only_pilot_observation_decision.refresh_from_decision(). Offline/authority-side
only; no DB access, no network, no production credentials. Generic capability.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import time
from datetime import datetime, timezone

import owner_only_pilot_observation_decision as od

REVOCATION_FIELDS = frozenset({'revoked', 'installationEpoch', 'activeReleaseDigest', 'checkedAt'})
OBSERVATION_FIELDS = frozenset({'ownerProvenance', 'revocation'})
MAX_OBSERVATION_AGE = 300.0
STATE_SCHEMA = 'ats.owner-only-pilot-media-runtime-state.v1'


class IssueError(ValueError):
    pass


def _need(cond, message):
    if not cond:
        raise IssueError(message)


def _iso(epoch):
    return datetime.fromtimestamp(int(epoch), tz=timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def _load_private(private_key_pem):
    from cryptography.hazmat.primitives.serialization import load_pem_private_key
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    try:
        key = load_pem_private_key(private_key_pem.encode('ascii'), password=None)
    except Exception:
        raise IssueError('authority private key could not be parsed') from None
    _need(isinstance(key, Ed25519PrivateKey), 'authority private key is not Ed25519')
    return key


def _public_pem(private_key):
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    return private_key.public_key().public_bytes(Encoding.PEM, PublicFormat.SubjectPublicKeyInfo).decode()


def _key_id(public_key):
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    der = public_key.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo)
    return hashlib.sha256(der).hexdigest()


def validate_observation(observation, scope, now_epoch):
    """Validate a fresh authoritative nonrevocation observation against the state scope.

    Accepts the operator observation shape {ownerProvenance?, revocation} where
    revocation has exactly revoked/installationEpoch/activeReleaseDigest/checkedAt.
    Returns the checkedAt epoch."""
    _need(isinstance(observation, dict), 'observation must be a JSON object')
    _need(set(observation) <= OBSERVATION_FIELDS, 'observation has unknown fields')
    _need('revocation' in observation, 'observation revocation is missing')
    rev = observation['revocation']
    _need(isinstance(rev, dict) and set(rev) == REVOCATION_FIELDS,
          'observation revocation fields are not exact')
    _need(rev['revoked'] is False,
          'observation is revoked; a nonrevocation decision cannot be issued')
    _need(rev['installationEpoch'] == scope.get('installationEpoch'),
          'observation installationEpoch differs from state scope')
    _need(rev['activeReleaseDigest'] == scope.get('activeReleaseDigest'),
          'observation activeReleaseDigest differs from state scope')
    checked = od.parse_iso(rev.get('checkedAt'))
    _need(abs(now_epoch - checked) <= MAX_OBSERVATION_AGE,
          'observation is stale or in the future (must be within 300s)')
    return checked


def build_decision(state_bytes, observation, authority_private_key_pem, now_epoch=None,
                   operator_public_key_pem=None):
    """Issue a signed observation decision from a verified fresh observation + state."""
    now = float(time.time() if now_epoch is None else now_epoch)
    raw = bytes(state_bytes)
    try:
        state = json.loads(raw.decode('utf-8'))
    except Exception:
        raise IssueError('state evidence is not valid UTF-8 JSON') from None
    _need(isinstance(state, dict), 'state evidence must be a JSON object')
    _need(state.get('schema') == STATE_SCHEMA, 'state schema is not recognized')
    auth = state.get('authorization') or {}
    scope = auth.get('scope') or {}
    _need(isinstance(scope, dict) and scope.get('installationId') and
          isinstance(scope.get('installationEpoch'), int) and
          scope.get('activeReleaseDigest'), 'state authorization scope is invalid')
    if operator_public_key_pem is not None:
        od.verify_state_signature(raw, operator_public_key_pem)
    issued = od.parse_iso(auth.get('issuedAt'))
    state_expires = od.parse_iso(auth.get('expiresAt'))
    _need(issued <= now < state_expires, 'state authorization is expired or not yet valid')
    checked = validate_observation(observation, scope, now)
    state_sha = od.state_digests(raw)[0]
    issuance_id = auth.get('issuanceId')
    if issuance_id is not None:
        _need(isinstance(issuance_id, str) and od.HEX64.fullmatch(issuance_id),
              'state authorization issuanceId is invalid')
    expires_epoch = int(min(checked + 300.0, state_expires, now + 300.0))
    _need(expires_epoch > now,
          'observation is too stale to mint a positive nonrevocation window')
    decision = {'schema': od.SCHEMA,
                'installationId': scope['installationId'],
                'installationEpoch': scope['installationEpoch'],
                'activeReleaseDigest': scope['activeReleaseDigest'],
                'stateSha256': state_sha,
                'revoked': False,
                'checkedAt': observation['revocation']['checkedAt'],
                'expiresAt': _iso(expires_epoch),
                'source': 'authoritative-observation-issuer'}
    if issuance_id is not None:
        decision['issuanceId'] = issuance_id
    private = _load_private(authority_private_key_pem)
    signature = private.sign(od.canonical_bytes(od.signed_payload(decision)))
    decision['decisionSignature'] = {'algorithm': 'Ed25519',
                                     'keyId': _key_id(private.public_key()),
                                     'signature': base64.b64encode(signature).decode('ascii')}
    pub = _public_pem(private)
    od.verify_decision_signature(decision, pub)
    od.validate_decision(decision, now)
    _need(decision['stateSha256'] == state_sha and decision['revoked'] is False,
          'issued decision self-check failed')
    return decision


def issue_from_files(state_path, observation_path, authority_private_key_path,
                     authority_public_key_path=None, operator_public_key_path=None,
                     now_epoch=None, out_path=None):
    state_bytes = open(state_path, 'rb').read()
    observation = json.loads(open(observation_path, 'r', encoding='utf-8').read())
    private_pem = open(authority_private_key_path, 'r', encoding='utf-8').read()
    operator_pem = None
    if operator_public_key_path:
        operator_pem = open(operator_public_key_path, 'r', encoding='utf-8').read()
    decision = build_decision(state_bytes, observation, private_pem, now_epoch,
                              operator_public_key_pem=operator_pem)
    if authority_public_key_path:
        expected = open(authority_public_key_path, 'r', encoding='utf-8').read()
        od.verify_decision_signature(decision, expected)
    raw = (json.dumps(decision, ensure_ascii=False, separators=(',', ':')) + '\n').encode('utf-8')
    if out_path:
        open(out_path, 'wb').write(raw)
    return raw, decision


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest='command')
    iss = sub.add_parser('issue', help='issue one signed observation decision from a fresh observation')
    iss.add_argument('--state', required=True)
    iss.add_argument('--observation', required=True)
    iss.add_argument('--authority-private-key', required=True)
    iss.add_argument('--authority-public-key')
    iss.add_argument('--operator-public-key')
    iss.add_argument('--out', required=True)
    iss.add_argument('--now', type=float)
    a = ap.parse_args(argv)
    try:
        if a.command == 'issue':
            raw, decision = issue_from_files(a.state, a.observation, a.authority_private_key,
                                             a.authority_public_key, a.operator_public_key,
                                             a.now, a.out)
            print(json.dumps({'ok': True, 'decisionSha256': od.decision_sha256(decision),
                              'installationId': decision['installationId'],
                              'checkedAt': decision['checkedAt'], 'expiresAt': decision['expiresAt'],
                              'issuanceId': decision.get('issuanceId'), 'out': a.out}, sort_keys=True))
            return 0
        ap.print_help(); return 2
    except (IssueError, od.DecisionError) as exc:
        print(json.dumps({'ok': False, 'error': str(exc)}, sort_keys=True))
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
