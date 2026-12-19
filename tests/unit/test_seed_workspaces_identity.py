"""seed-workspaces.py must never seed the 'my-company' placeholder (Dec 19 fix)."""
import importlib.util
import json
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

_SCRIPT = Path(__file__).resolve().parent.parent.parent / "scripts" / "seed-workspaces.py"
spec = importlib.util.spec_from_file_location("seed_workspaces", _SCRIPT)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


@pytest.fixture(autouse=True)
def _env(monkeypatch, tmp_path):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("CC_INSTALL_DIR", str(tmp_path))
    monkeypatch.chdir(tmp_path)
    for v in ("COMPANY_NAME", "MC_COMPANY_ID"):
        monkeypatch.delenv(v, raising=False)


def _cfg(tmp_path, name):
    d = tmp_path / "config"
    d.mkdir(exist_ok=True)
    (d / "company-config.json").write_text(json.dumps({"companyName": name}))


def test_no_identity_returns_none_not_placeholder(monkeypatch):
    monkeypatch.setattr(mod, "_read_company_config", lambda: ("", ""))
    assert mod.resolve_company_identity() == (None, None)


def test_config_name_resolves_real_slug(tmp_path):
    _cfg(tmp_path, "RevBev Enterprises")
    assert mod.resolve_company_identity() == ("RevBev Enterprises", "revbev-enterprises")


def test_template_config_name_is_not_an_identity(tmp_path):
    _cfg(tmp_path, "Your Company")
    assert mod._read_company_config() == ("", "")


def test_env_identity_beats_config(tmp_path, monkeypatch):
    _cfg(tmp_path, "Other Co")
    monkeypatch.setenv("MC_COMPANY_ID", "revbev-enterprises")
    monkeypatch.setenv("COMPANY_NAME", "RevBev Enterprises")
    assert mod.resolve_company_identity()[1] == "revbev-enterprises"


def test_sentinel_identity_ignored(monkeypatch):
    monkeypatch.setattr(mod, "_read_company_config", lambda: ("", ""))
    monkeypatch.setenv("MC_COMPANY_ID", "default")
    assert mod.resolve_company_identity() == (None, None)


def test_seed_refuses_placeholder(tmp_path):
    with pytest.raises(ValueError):
        mod.seed(str(tmp_path / "x.db"), [], "My Company", "my-company")


def test_cli_stops_with_clear_message_when_identity_unknown(tmp_path):
    db = tmp_path / "mc.db"
    sqlite3.connect(db).close()
    ws = tmp_path / ".openclaw/workspaces/command-center/marketing"
    ws.mkdir(parents=True)
    r = subprocess.run([sys.executable, str(_SCRIPT)], capture_output=True, text=True,
                       env={"HOME": str(tmp_path), "PATH": "/usr/bin:/bin", "DASHBOARD_DB_PATH": str(db),
                            "CC_INSTALL_DIR": str(tmp_path)},
                       cwd=tmp_path)
    assert r.returncode == 1
    assert "refusing to use the placeholder" in r.stderr
    assert sqlite3.connect(db).execute("SELECT name FROM sqlite_master").fetchall() == []


def _seeded_placeholder(tmp_path):
    db = tmp_path / "mc.db"
    mod.seed(str(db), [{"id": "marketing", "name": "Marketing"}], "RevBev Enterprises", "revbev-enterprises")
    c = sqlite3.connect(db)
    c.execute("UPDATE companies SET id='my-company', slug='my-company', name='My Company'")
    c.execute("UPDATE workspaces SET company_id='my-company'")
    c.commit()
    c.close()
    return db


def test_repair_dry_run_changes_nothing_then_apply_renames(tmp_path):
    db = _seeded_placeholder(tmp_path)
    mod.repair_placeholder(str(db), "RevBev Enterprises", "revbev-enterprises")
    c = sqlite3.connect(db)
    assert c.execute("SELECT id FROM companies").fetchone()[0] == "my-company"
    c.close()
    mod.repair_placeholder(str(db), "RevBev Enterprises", "revbev-enterprises", apply=True)
    c = sqlite3.connect(db)
    assert c.execute("SELECT id, slug, name FROM companies").fetchall() == [
        ("revbev-enterprises", "revbev-enterprises", "RevBev Enterprises")]
    assert c.execute("SELECT company_id FROM workspaces").fetchall() == [("revbev-enterprises",)]
    c.close()


def test_identity_read_from_install_env_local(tmp_path):
    # The app loads MC_COMPANY_ID from .env.local; a shell run of this script does not.
    _cfg(tmp_path, "RevBev Enterprises LLC")
    (tmp_path / ".env.local").write_text('FOO=1\nexport MC_COMPANY_ID="revbev-enterprises"  # tenant\n')
    assert mod.resolve_company_identity() == ("RevBev Enterprises LLC", "revbev-enterprises")


def test_skill23_template_folder_is_not_a_company(monkeypatch):
    monkeypatch.setattr(mod, "_read_company_config", lambda: ("", ""))
    assert mod.resolve_company_identity("my AI company departments") == (None, None)


def _cli(tmp_path, db, *args):
    return subprocess.run([sys.executable, str(_SCRIPT), *args], capture_output=True, text=True,
                          env={"HOME": str(tmp_path), "PATH": "/usr/bin:/bin", "DASHBOARD_DB_PATH": str(db),
                               "CC_INSTALL_DIR": str(tmp_path)}, cwd=tmp_path)


def test_cli_repair_dry_run_by_default_then_apply(tmp_path):
    db = _seeded_placeholder(tmp_path)
    c = sqlite3.connect(db)
    c.execute("INSERT INTO companies (id, name, slug) VALUES ('other-co', 'Other Co', 'other-co')")
    c.execute("INSERT INTO workspaces (id, name, slug, company_id) VALUES ('x', 'X', 'x', 'other-co')")
    c.commit()
    c.close()
    _cfg(tmp_path, "RevBev Enterprises")
    before = db.read_bytes()
    r = _cli(tmp_path, db, "--repair-placeholder")
    assert r.returncode == 0 and "WOULD" in r.stdout
    assert db.read_bytes() == before
    r = _cli(tmp_path, db, "--repair-placeholder", "--apply")
    assert r.returncode == 0, r.stderr
    c = sqlite3.connect(db)
    assert sorted(c.execute("SELECT id FROM companies").fetchall()) == [("other-co",), ("revbev-enterprises",)]
    assert sorted(c.execute("SELECT id, company_id FROM workspaces").fetchall()) == [
        ("marketing", "revbev-enterprises"), ("x", "other-co")]
    c.close()


def test_cli_repair_without_identity_stops(tmp_path):
    db = _seeded_placeholder(tmp_path)
    before = db.read_bytes()
    r = _cli(tmp_path, db, "--repair-placeholder", "--apply")
    assert r.returncode == 1 and "refusing to use the placeholder" in r.stderr
    assert db.read_bytes() == before


def test_apply_alone_is_rejected(tmp_path):
    r = _cli(tmp_path, tmp_path / "none.db", "--apply")
    assert r.returncode == 2 and "--repair-placeholder" in r.stderr
