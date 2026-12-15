"""Q12 — Hostinger->Contabo move: every roster box must be reachable, and both Contabo servers must be read.

Two defects proven on 2026-12-09 against the live roster (~/clawd/accounts/fleet-roster.json,
40 boxes: 4 hostinger, 9 contabo, 26 mac, 1 local):

1. `reconcile --check-contabo` enumerated ONLY "contabo-host" (Server 1). Five Contabo roster
   boxes live on "contabo-host-2", so the leg that exists to catch a silently-dropped box could
   never see them.

2. Nothing checked that a VPS-class roster box has a route at all. Eight VPS rows in the live
   canonical roster carry no ssh_target while box-registry.json routes them: the two copies
   disagree and an op that reads the roster sees an unrouted box. (Evidence with the real box
   ids is in the dec8-fixes ticket, not in this public repo.)

Hermetic: every test builds its own HOME under the runner's temp dir, writes the roster,
box-registry, probe-fleet.sh and CF-token map there, and never opens a socket.
Runs under pytest (CI) and standalone: `python3 -B tests/unit/test_fleet_gate_q12_routes.py`.
"""
import contextlib
import importlib.util
import io
import json
import os
import subprocess
import tempfile
from pathlib import Path

_GATE = Path(__file__).resolve().parent.parent.parent / "accounts" / "fleet-coverage-gate.py"


def _box(client, provider, kind, probe_match, **extra):
    d = {"client": client, "provider": provider, "kind": kind, "probe_match": probe_match,
         "registry_id": probe_match}
    d.update(extra)
    return d


class Gate:
    """A loaded gate module pointed at one hermetic HOME."""

    def __init__(self, tmp_path, boxes, registry_boxes, tokens=None):
        home = Path(tmp_path) / "home"
        (home / "clawd" / "fleet-prover").mkdir(parents=True)
        (home / "clawd" / "fleet-heartbeat" / "scripts").mkdir(parents=True)
        (home / ".openclaw" / "fleet").mkdir(parents=True)
        (home / "clawd" / "fleet-prover" / "box-registry.json").write_text(
            json.dumps({"boxes": registry_boxes}))
        roster = Path(tmp_path) / "fleet-roster.json"
        roster.write_text(json.dumps({"boxes": boxes}))
        self.roster_path = str(roster)

        probe = home / "clawd" / "fleet-heartbeat" / "scripts" / "probe-fleet.sh"
        probe.write_text("#!/usr/bin/env bash\nROSTER=(\n" + "".join(
            '  "%s"\n' % m.get("probe_match") for m in boxes.values() if m.get("probe_match"))
            + ")\n")

        token_map = home / ".openclaw" / "fleet" / "cf-token-map.json"
        token_map.write_text(json.dumps({"tokens": tokens or {}}))

        old_home, old_cf = os.environ.get("HOME"), os.environ.get("CF_TOKEN_MAP")
        os.environ["HOME"] = str(home)
        os.environ["CF_TOKEN_MAP"] = str(token_map)
        try:
            spec = importlib.util.spec_from_file_location("fleet_coverage_gate_q12", _GATE)
            self.mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(self.mod)
        finally:
            if old_home is None:
                os.environ.pop("HOME", None)
            else:
                os.environ["HOME"] = old_home
            if old_cf is None:
                os.environ.pop("CF_TOKEN_MAP", None)
            else:
                os.environ["CF_TOKEN_MAP"] = old_cf

        self.ssh_hosts = []

    def reconcile(self, check_contabo=False, ssh_out=None):
        """Run reconcile; ssh_out maps host -> simulated `docker ps` stdout."""
        real_run = self.mod.subprocess.run
        gate = self

        def fake_run(argv, *a, **kw):
            if argv and argv[0] == "ssh":
                host = argv[-2]
                gate.ssh_hosts.append(host)
                if ssh_out is not None:
                    return subprocess.CompletedProcess(argv, 0, ssh_out.get(host, ""), "")
            return real_run(argv, *a, **kw)

        self.mod.subprocess.run = fake_run
        try:
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = self.mod.reconcile(self.mod.load_roster(self.roster_path), check_contabo)
            return rc, buf.getvalue()
        finally:
            self.mod.subprocess.run = real_run

import re


import re


def _kinds(result):
    """Problem kinds from one reconcile result: [(KIND, box)] parsed off the report."""
    _rc, out = result
    return re.findall(r"^  \[([A-Z_]+)\] ([^:]+):", out, re.M)


def _warn_kinds(result):
    _rc, out = result
    return re.findall(r"^    \[WARN ([A-Z_]+)\]", out, re.M)


def _has(result, kind, box=None):
    return any(k == kind and (box is None or b.strip() == box) for k, b in _kinds(result))


def test_roster_missing_a_route_the_registry_has_warns(tmp_path):
    """Live case: 4 Contabo + 4 Hostinger roster rows carry no ssh_target while
    box-registry.json routes them. Real drift, box still reachable -> warning."""
    boxes = {"oc-client-a": _box("Client A", "contabo", "contabo", "oc-client-a")}
    gate = Gate(tmp_path, boxes, {"oc-client-a": {"ssh_target": "contabo-host-2",
                                                        "container": "oc-client-a"}})
    result = gate.reconcile()
    assert not _has(result, "ROSTER_BOX_UNROUTABLE"), result
    assert "ROSTER_BOX_ROUTE_MISSING" in _warn_kinds(result), result


def test_box_reachable_by_nothing_is_a_problem(tmp_path):
    boxes = {"oc-client-a": _box("Client A", "contabo", "contabo", "oc-client-a")}
    gate = Gate(tmp_path, boxes, {"oc-client-a": {}})
    result = gate.reconcile()
    assert _has(result, "ROSTER_BOX_UNROUTABLE", "oc-client-a"), result


def test_placeholder_route_is_not_a_route(tmp_path):
    boxes = {"openclaw-aaaa": _box("Client B", "contabo", "contabo", "openclaw-aaaa",
                                   ssh_target="contabo - container not yet located")}
    gate = Gate(tmp_path, boxes, {"openclaw-aaaa": {}})
    result = gate.reconcile()
    assert _has(result, "ROSTER_BOX_UNROUTABLE", "openclaw-aaaa"), result


def test_routed_and_local_boxes_are_clean(tmp_path):
    boxes = {
        "oc-client-a": _box("Client A", "contabo", "contabo", "oc-client-a",
                                  ssh_target="contabo-host-2"),
        "rescue-clientc": _box("Client C (Mac mini)", "mac", "mac",
                                     "rescue-clientc.zerohumanworkforce.com",
                                     registry_id="rescue-clientc"),
        "blackceomacmini": {"client": "Operator", "provider": "operator", "kind": "local",
                            "probe_match": None},
    }
    gate = Gate(tmp_path, boxes, {k: {"ssh_target": None} for k in boxes},
                tokens={"rescue-clientc.zerohumanworkforce.com": "CLIENT_C"})
    result = gate.reconcile()
    assert _kinds(result) == [], result


def test_contabo_leg_reads_both_servers(tmp_path):
    boxes = {"oc-client-a": _box("Client A", "contabo", "contabo",
                                       "oc-client-a", ssh_target="contabo-host-2")}
    gate = Gate(tmp_path, boxes, {"oc-client-a": {"ssh_target": "contabo-host-2"}})
    gate.reconcile(check_contabo=True, ssh_out={})
    assert "contabo-host" in gate.ssh_hosts, gate.ssh_hosts
    assert "contabo-host-2" in gate.ssh_hosts, gate.ssh_hosts


def test_container_found_only_on_server_two_is_reported(tmp_path):
    boxes = {"oc-client-a": _box("Client A", "contabo", "contabo",
                                       "oc-client-a", ssh_target="contabo-host-2")}
    gate = Gate(tmp_path, boxes, {"oc-client-a": {"ssh_target": "contabo-host-2"}})
    result = gate.reconcile(check_contabo=True,
                            ssh_out={"contabo-host": "", "contabo-host-2": "oc-stranger-box\n"})
    assert _has(result, "CONTABO_LIVE_NOT_IN_ROSTER", "oc-stranger-box"), result


def _selfcheck():
    failed = 0
    for name, fn in sorted(globals().items()):
        if not name.startswith("test_") or not callable(fn):
            continue
        with tempfile.TemporaryDirectory(prefix="q12-") as d:
            try:
                fn(Path(d))
                print("PASS", name)
            except AssertionError as e:
                failed += 1
                print("FAIL", name, "-", str(e)[:600])
    print("%d checks failed" % failed)
    return failed


if __name__ == "__main__":
    raise SystemExit(1 if _selfcheck() else 0)
