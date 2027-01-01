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


# ── N2: the repair archives the placeholder company row, never deletes it ──

def _with_real_company(tmp_path):
    """Placeholder 'my-company' AND the real row both exist (the delete path)."""
    db = _seeded_placeholder(tmp_path)
    c = sqlite3.connect(db)
    c.execute("INSERT INTO companies (id, name, slug) VALUES "
              "('revbev-enterprises', 'RevBev Enterprises', 'revbev-enterprises')")
    c.execute("CREATE TABLE agents (id TEXT PRIMARY KEY, company_id TEXT)")
    c.execute("INSERT INTO agents (id, company_id) VALUES ('a1', 'my-company')")
    c.commit()
    c.close()
    return db


def test_repair_archives_placeholder_company_row_and_never_deletes(tmp_path):
    db = _with_real_company(tmp_path)
    c = sqlite3.connect(db)
    before = c.execute("SELECT COUNT(*) FROM companies").fetchone()[0]
    c.close()
    mod.repair_placeholder(str(db), "RevBev Enterprises", "revbev-enterprises", apply=True)
    c = sqlite3.connect(db)
    assert c.execute("SELECT COUNT(*) FROM companies").fetchone()[0] == before, "row count unchanged"
    old = c.execute(
        "SELECT id, archived_at, archived_reason FROM companies WHERE id='my-company'").fetchone()
    assert old and old[1], "the old row still exists, archived"
    assert "revbev-enterprises" in (old[2] or "")
    real = c.execute("SELECT archived_at FROM companies WHERE id='revbev-enterprises'").fetchone()
    assert real and not real[0], "the real company row is live"
    assert c.execute("SELECT company_id FROM workspaces WHERE id='marketing'").fetchone()[0] \
        == "revbev-enterprises"
    assert c.execute("SELECT company_id FROM agents WHERE id='a1'").fetchone()[0] \
        == "revbev-enterprises"
    c.close()


def test_repair_is_idempotent_second_run_plans_nothing(tmp_path):
    db = _with_real_company(tmp_path)
    mod.repair_placeholder(str(db), "RevBev Enterprises", "revbev-enterprises", apply=True)
    before = db.read_bytes()
    plan = mod.repair_placeholder(str(db), "RevBev Enterprises", "revbev-enterprises", apply=True)
    assert plan == []
    assert db.read_bytes() == before


def test_repair_archives_on_legacy_companies_table_without_archive_columns(tmp_path):
    db = tmp_path / "legacy.db"
    c = sqlite3.connect(db)
    c.execute("CREATE TABLE companies (id TEXT PRIMARY KEY, name TEXT NOT NULL, "
              "slug TEXT UNIQUE NOT NULL, industry TEXT, config TEXT DEFAULT '{}')")
    c.execute("CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, "
              "slug TEXT UNIQUE NOT NULL, description TEXT, icon TEXT, company_id TEXT DEFAULT 'default')")
    c.execute("INSERT INTO companies (id, name, slug) VALUES ('my-company', 'My Company', 'my-company')")
    c.execute("INSERT INTO companies (id, name, slug) VALUES "
              "('revbev-enterprises', 'RevBev Enterprises', 'revbev-enterprises')")
    c.execute("INSERT INTO workspaces (id, name, slug, company_id) "
              "VALUES ('marketing', 'Marketing', 'marketing', 'my-company')")
    c.commit()
    c.close()
    mod.repair_placeholder(str(db), "RevBev Enterprises", "revbev-enterprises", apply=True)
    c = sqlite3.connect(db)
    assert c.execute("SELECT COUNT(*) FROM companies").fetchone()[0] == 2
    assert c.execute("SELECT archived_at FROM companies WHERE id='my-company'").fetchone()[0]
    assert c.execute("SELECT company_id FROM workspaces WHERE id='marketing'").fetchone()[0] \
        == "revbev-enterprises"
    c.close()


# ── personas-ensure-contexts-rc3: no live workspace row under a placeholder ──

def test_repair_rehomes_default_rows_so_persona_contexts_see_one_company(tmp_path):
    db = tmp_path / "mc.db"
    mod.seed(str(db), [{"id": "marketing", "name": "Marketing"}], "RevBev Enterprises", "revbev-enterprises")
    c = sqlite3.connect(db)
    c.execute("ALTER TABLE workspaces ADD COLUMN archived_at TEXT")
    c.execute("ALTER TABLE workspaces ADD COLUMN archived_reason TEXT")
    c.execute("INSERT OR IGNORE INTO companies (id, name, slug) VALUES ('default', 'Default', 'default')")
    c.execute("INSERT INTO workspaces (id, name, slug, company_id) "
              "VALUES ('default', 'Unsorted', 'default', 'default')")
    c.execute("INSERT INTO workspaces (id, name, slug, company_id) "
              "VALUES ('podcast', 'Podcast', 'podcast', 'default')")
    c.commit()
    c.close()
    mod.repair_placeholder(str(db), "RevBev Enterprises", "revbev-enterprises", apply=True)
    c = sqlite3.connect(db)
    # ensure_persona_contexts.py reads DISTINCT company_id of live workspaces
    live_ids = {r[0] for r in c.execute(
        "SELECT DISTINCT company_id FROM workspaces WHERE archived_at IS NULL") if r[0]}
    assert live_ids == {"revbev-enterprises"}
    assert c.execute("SELECT company_id FROM workspaces WHERE id='default'").fetchone()[0] \
        == "revbev-enterprises"
    assert c.execute("SELECT company_id FROM workspaces WHERE id='podcast'").fetchone()[0] \
        == "revbev-enterprises"
    assert c.execute("SELECT archived_at FROM companies WHERE id='default'").fetchone()[0]
    assert c.execute("SELECT COUNT(*) FROM companies").fetchone()[0] == 2, "default row kept, not deleted"
    c.close()


def test_seed_rehomes_rows_left_under_placeholder_company(tmp_path):
    db = tmp_path / "mc.db"
    c = sqlite3.connect(db)
    c.execute("CREATE TABLE companies (id TEXT PRIMARY KEY, name TEXT NOT NULL, "
              "slug TEXT UNIQUE NOT NULL, industry TEXT, config TEXT DEFAULT '{}')")
    c.execute("CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, "
              "slug TEXT UNIQUE NOT NULL, description TEXT, icon TEXT, company_id TEXT DEFAULT 'default')")
    c.execute("INSERT INTO companies (id, name, slug) VALUES ('default', 'Default', 'default')")
    c.execute("INSERT INTO companies (id, name, slug) VALUES ('my-company', 'My Company', 'my-company')")
    c.execute("INSERT INTO workspaces (id, name, slug, company_id) "
              "VALUES ('default', 'Unsorted', 'default', 'default')")
    c.execute("INSERT INTO workspaces (id, name, slug, company_id) "
              "VALUES ('podcast', 'Podcast', 'podcast', 'default')")
    c.execute("INSERT INTO workspaces (id, name, slug, company_id) "
              "VALUES ('legacy', 'Legacy', 'legacy', 'my-company')")
    c.commit()
    c.close()
    mod.seed(str(db), [{"id": "marketing", "name": "Marketing"}], "RevBev Enterprises", "revbev-enterprises")
    c = sqlite3.connect(db)
    assert {r[0] for r in c.execute("SELECT DISTINCT company_id FROM workspaces")} \
        == {"revbev-enterprises"}, "the seeder leaves no row under a placeholder company"
    assert c.execute("SELECT COUNT(*) FROM companies").fetchone()[0] == 3, "placeholder rows kept, not deleted"
    for oid in ("default", "my-company"):
        assert c.execute("SELECT archived_at FROM companies WHERE id=?", (oid,)).fetchone()[0]
    assert c.execute("SELECT company_id FROM workspaces WHERE id='marketing'").fetchone()[0] \
        == "revbev-enterprises"
    c.close()


def test_repair_refuses_ambiguous_placeholders_instead_of_guessing(tmp_path):
    db = _seeded_placeholder(tmp_path)
    c = sqlite3.connect(db)
    c.execute("UPDATE companies SET id='default', slug='default', name='Default' WHERE id='my-company'")
    c.execute("INSERT INTO companies (id, name, slug) "
              "VALUES ('command-center', 'Command Center', 'command-center')")
    c.commit()
    c.close()
    with pytest.raises(ValueError, match="ambiguous.*command-center.*default|ambiguous.*default.*command-center"):
        mod.repair_placeholder(str(db), "RevBev Enterprises", "revbev-enterprises", apply=True)
    c = sqlite3.connect(db)
    assert sorted(c.execute("SELECT id FROM companies").fetchall()) \
        == [("command-center",), ("default",)], "refused: nothing renamed"
    assert c.execute("SELECT company_id FROM workspaces WHERE id='marketing'").fetchone()[0] \
        == "my-company", "refused: nothing re-homed"
    c.close()


def test_repair_refuses_placeholder_target(tmp_path):
    db = _seeded_placeholder(tmp_path)
    before = db.read_bytes()
    with pytest.raises(ValueError, match="placeholder"):
        mod.repair_placeholder(str(db), "Default", "default", apply=True)
    assert db.read_bytes() == before


def test_repair_targets_existing_company_row_when_id_differs_from_slug(tmp_path):
    db = tmp_path / "mc.db"
    c = sqlite3.connect(db)
    c.execute("CREATE TABLE companies (id TEXT PRIMARY KEY, name TEXT NOT NULL, "
              "slug TEXT UNIQUE NOT NULL, industry TEXT, config TEXT DEFAULT '{}')")
    c.execute("CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, "
              "slug TEXT UNIQUE NOT NULL, description TEXT, icon TEXT, company_id TEXT DEFAULT 'default')")
    c.execute("INSERT INTO companies (id, name, slug) VALUES ('realco-id', 'RealCo', 'realco')")
    c.execute("INSERT INTO companies (id, name, slug) VALUES ('default', 'Default', 'default')")
    c.execute("INSERT INTO workspaces (id, name, slug, company_id) "
              "VALUES ('default', 'Unsorted', 'default', 'default')")
    c.commit()
    c.close()
    mod.repair_placeholder(str(db), "RealCo", "realco", apply=True)
    c = sqlite3.connect(db)
    assert c.execute("SELECT company_id FROM workspaces WHERE id='default'").fetchone()[0] == "realco-id"
    assert c.execute("SELECT archived_at FROM companies WHERE id='default'").fetchone()[0]
    assert c.execute("SELECT COUNT(*) FROM companies").fetchone()[0] == 2
    c.close()


def test_repair_renames_placeholder_row_whose_slug_was_already_renamed(tmp_path):
    # companies holds only id='default' with slug already renamed in place to the
    # real slug -- a sentinel row is a placeholder to repair, never the real company.
    db = tmp_path / "mc.db"
    c = sqlite3.connect(db)
    c.execute("CREATE TABLE companies (id TEXT PRIMARY KEY, name TEXT NOT NULL, "
              "slug TEXT UNIQUE NOT NULL, industry TEXT, config TEXT DEFAULT '{}')")
    c.execute("CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, "
              "slug TEXT UNIQUE NOT NULL, description TEXT, icon TEXT, company_id TEXT DEFAULT 'default')")
    c.execute("INSERT INTO companies (id, name, slug) VALUES ('default', 'Default', 'revbev-enterprises')")
    c.execute("INSERT INTO workspaces (id, name, slug, company_id) "
              "VALUES ('marketing', 'Marketing', 'marketing', 'default')")
    c.commit()
    c.close()
    mod.repair_placeholder(str(db), "RevBev Enterprises", "revbev-enterprises", apply=True)
    c = sqlite3.connect(db)
    assert c.execute("SELECT id, slug, name FROM companies").fetchall() \
        == [("revbev-enterprises", "revbev-enterprises", "RevBev Enterprises")]
    assert c.execute("SELECT company_id FROM workspaces").fetchone()[0] == "revbev-enterprises"
    c.close()


def test_repair_apply_is_one_transaction_all_or_nothing(tmp_path):
    db = _with_real_company(tmp_path)
    c = sqlite3.connect(db)
    c.execute("CREATE TABLE stubborn (id TEXT PRIMARY KEY, "
              "company_id TEXT CHECK (company_id <> 'revbev-enterprises'))")
    c.execute("INSERT INTO stubborn (id, company_id) VALUES ('s1', 'my-company')")
    c.commit()
    c.close()
    with pytest.raises(sqlite3.IntegrityError):
        mod.repair_placeholder(str(db), "RevBev Enterprises", "revbev-enterprises", apply=True)
    c = sqlite3.connect(db)
    assert c.execute("SELECT company_id FROM workspaces WHERE id='marketing'").fetchone()[0] \
        == "my-company", "a failed apply must leave the workspace re-home untouched"
    cols = [r[1] for r in c.execute("PRAGMA table_info(companies)")]
    archived = c.execute("SELECT archived_at FROM companies WHERE id='my-company'").fetchone()[0] \
        if "archived_at" in cols else None
    assert not archived, "the archive stamp rolls back with the transaction"
    assert c.execute("SELECT company_id FROM agents WHERE id='a1'").fetchone()[0] == "my-company"
    c.close()


def test_cli_repair_refuses_ambiguous_placeholder_shape(tmp_path):
    db = _seeded_placeholder(tmp_path)
    c = sqlite3.connect(db)
    c.execute("UPDATE companies SET id='default', slug='default', name='Default' WHERE id='my-company'")
    c.execute("INSERT INTO companies (id, name, slug) "
              "VALUES ('command-center', 'Command Center', 'command-center')")
    c.commit()
    c.close()
    _cfg(tmp_path, "RevBev Enterprises")
    r = _cli(tmp_path, db, "--repair-placeholder", "--apply")
    assert r.returncode == 1 and "ambiguous" in r.stderr

