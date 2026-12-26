#!/usr/bin/env python3
"""SWARM-1415 item 2 follow-up — disabled-by-default operator schedule connector.

Connects freshly issued observation decisions (see owner_only_pilot_observation_issuer.py)
to the operator refresh path. A tick only applies a decision that is: signed by the pinned
authority, within its <=300s window, bound to the current state (operator validates), and
newer than every decision already consumed for that installation. With no fresh decision a
tick does nothing: this is NOT a timer that restamps observed_at/fresh_until. It needs no
private signing key (only public keys) and is DISABLED unless explicitly enabled.
"""
from __future__ import annotations

import argparse
import json
import os
import time
from pathlib import Path

import owner_only_pilot_observation_decision as od

ENV_SCHEDULE_ENABLED = 'OWNER_ONLY_PILOT_OBSERVATION_SCHEDULE_ENABLED'
LEDGER_PRESENT_SQL = "SELECT to_regclass('public.owner_only_pilot_observation_decision') IS NOT NULL"
LEDGER_MAX_CHECKED_SQL = ('SELECT max(checked_at) FROM owner_only_pilot_observation_decision '
                          'WHERE installation_id=%s')


class ScheduleError(ValueError):
    pass


def _need(cond, message):
    if not cond:
        raise ScheduleError(message)


def enabled():
    return os.environ.get(ENV_SCHEDULE_ENABLED) == '1'


def _require_enabled():
    _need(enabled(),
          'disabled: set OWNER_ONLY_PILOT_OBSERVATION_SCHEDULE_ENABLED=1 explicitly to run a tick')


def find_candidates(decision_dir, authority_public_key_pem, now_epoch=None):
    """Load + verify decision files; return fresh candidates sorted by checkedAt desc."""
    now = float(time.time() if now_epoch is None else now_epoch)
    out = []
    for path in sorted(Path(decision_dir).glob('*.json')):
        try:
            raw = path.read_bytes()
            decision = json.loads(raw.decode('utf-8'))
            od.verify_decision_signature(decision, authority_public_key_pem)
            od.validate_decision(decision, now)
            _need(decision.get('revoked') is False, 'revoked decision is not a refresh decision')
            checked = od.parse_iso(decision['checkedAt'])
            out.append({'checkedEpoch': checked, 'decisionSha256': od.decision_sha256(decision),
                        'installationId': decision['installationId'], 'decision': decision,
                        'raw': raw, 'path': str(path)})
        except Exception:
            continue
    out.sort(key=lambda c: c['checkedEpoch'], reverse=True)
    return out


def tick(decision_dir=None, authority_public_key_pem=None, operator_public_key_pem=None,
         now_epoch=None, apply=False, conn=None, decision_file=None):
    """One operator tick. No decision -> no write. Disabled unless env flag set."""
    _require_enabled()
    now = float(time.time() if now_epoch is None else now_epoch)
    _need(authority_public_key_pem is not None and operator_public_key_pem is not None,
          'authority and operator public keys are required')
    if decision_file is not None:
        candidates = find_candidates(Path(decision_file).resolve().parent, authority_public_key_pem, now)
        candidates = [c for c in candidates if Path(c['path']).resolve() == Path(decision_file).resolve()]
    else:
        _need(decision_dir is not None, 'decision dir or decision file is required')
        candidates = find_candidates(decision_dir, authority_public_key_pem, now)
    summary = {'ok': True, 'action': 'observation-schedule-tick', 'applied': 0,
               'candidates': [{'decisionSha256': c['decisionSha256'], 'checkedAt': c['decision']['checkedAt'],
                               'installationId': c['installationId']} for c in candidates]}
    if not candidates:
        summary['reason'] = 'no fresh signed decision; nothing to do (no restamp)'
        return summary
    if not apply:
        summary['reason'] = 'dry-run; pass --apply to refresh'
        return summary
    import owner_only_pilot_store_operator as operator
    own = conn is None
    conn, own = operator._conn_for(conn)
    try:
        with conn.cursor() as cur:
            cur.execute(LEDGER_PRESENT_SQL)
            row = cur.fetchone()
            _need(row is not None and bool(row[0]),
                  'observation decision ledger migration is missing: apply '
                  'migration-owner-only-pilot-observation-decision.sql before scheduling')
        for c in candidates:
            with conn.cursor() as cur:
                cur.execute(LEDGER_MAX_CHECKED_SQL, (c['installationId'],))
                prior = cur.fetchone()
            prior_epoch = None
            if prior is not None and prior[0] is not None:
                prior_epoch = od._epoch(prior[0])
            if prior_epoch is not None and c['checkedEpoch'] <= prior_epoch:
                summary.setdefault('skipped', []).append(
                    {'decisionSha256': c['decisionSha256'], 'reason': 'not a new observation (not newer than consumed decision)'})
                continue
            try:
                out = operator.refresh_from_decision(
                    conn=conn, now_epoch=now, authority_public_key_pem=authority_public_key_pem,
                    operator_public_key_pem=operator_public_key_pem, decision_bytes=c['raw'])
            except Exception as exc:
                summary.setdefault('skipped', []).append(
                    {'decisionSha256': c['decisionSha256'], 'reason': str(exc)[:200]})
                continue
            summary['applied'] = 1
            summary['result'] = out
            break
        if summary['applied'] == 0:
            summary['reason'] = 'no candidate could be applied'
        return summary
    finally:
        if own:
            conn.close()


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest='command')
    tk = sub.add_parser('tick', help='one disabled-by-default operator schedule tick')
    tk.add_argument('--decision-dir')
    tk.add_argument('--decision')
    tk.add_argument('--authority-public-key', required=True)
    tk.add_argument('--operator-public-key', required=True)
    tk.add_argument('--now', type=float)
    tk.add_argument('--apply', action='store_true')
    a = ap.parse_args(argv)
    try:
        if a.command == 'tick':
            authority = open(a.authority_public_key, 'r', encoding='utf-8').read()
            operator = open(a.operator_public_key, 'r', encoding='utf-8').read()
            out = tick(decision_dir=a.decision_dir, decision_file=a.decision,
                       authority_public_key_pem=authority, operator_public_key_pem=operator,
                       now_epoch=a.now, apply=a.apply)
            print(json.dumps(out, sort_keys=True))
            return 0 if out.get('ok') else 2
        ap.print_help(); return 2
    except (ScheduleError, od.DecisionError) as exc:
        print(json.dumps({'ok': False, 'error': str(exc)}, sort_keys=True))
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
