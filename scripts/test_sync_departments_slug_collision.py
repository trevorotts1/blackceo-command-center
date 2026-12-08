"""Distinct, stable, idempotent workspace slugs in the department sync.

Ground truth (2026-12-06 and 2026-12-08, operator Mac Mini Big Fleet Roll): Command
Center phase 6c crashed in reseed_workspaces with
`sqlite3.IntegrityError: UNIQUE constraint failed: workspaces.slug` because the build
carries both "billing" and "billing-finance". The alias table folded "billing" onto the
"billing-finance" row, and a build entry whose id or slug was already held by an
archived or other-company row was inserted with slug == id regardless.

    python3 -m pytest scripts/test_sync_departments_slug_collision.py
"""
import importlib.util
import os
import sqlite3
import sys

import pytest

_SCRIPTS = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(_SCRIPTS), "shared-utils"))


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, os.path.join(_SCRIPTS, filename))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_sync = _load("sync_departments_slug_collision", "sync-departments-from-build-state.py")

COMPANY = {"slug": "acme", "name": "Acme", "industry": "Widgets",
           "brand_primary": "#000", "brand_accent": "#111", "brand_text": "#222"}

# Pairs where one build id is an alias of (or folds onto) the other.
PAIRS = [
    ("billing", "billing-finance"),
    ("legal", "legal-compliance"),
    ("video", "video-production"),
    ("audio", "audio-production"),
    ("support", "customer-support"),
]


def _db(tmp_path, workspaces=()):
    path = str(tmp_path / "mission-control.db")
    conn = sqlite3.connect(path)
    conn.execute("""CREATE TABLE workspaces (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT UNIQUE NOT NULL,
        description TEXT, icon TEXT, company_id TEXT DEFAULT 'default',
        archived_at TEXT, archived_reason TEXT)""")
    conn.execute("""CREATE TABLE tasks (id TEXT PRIMARY KEY, workspace_id TEXT, status TEXT)""")
    conn.execute("""CREATE TABLE companies (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT UNIQUE NOT NULL,
        industry TEXT, config TEXT DEFAULT '{}')""")
    conn.execute("""CREATE TABLE agents (id TEXT PRIMARY KEY, workspace_id TEXT)""")
    for w in workspaces:
        conn.execute(
            "INSERT INTO workspaces (id, name, slug, company_id, archived_at) VALUES (?, ?, ?, ?, ?)",
            (w["id"], w.get("name", w["id"].title()), w.get("slug", w["id"]),
             w.get("company_id", "acme"), w.get("archived_at")))
    conn.commit()
    conn.close()
    return path


def _rows(path):
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    out = {r["id"]: dict(r) for r in conn.execute("SELECT * FROM workspaces")}
    conn.close()
    return out


def _dept(did):
    return {"id": did, "name": did.replace("-", " ").title(), "emoji": "\U0001f4c1"}


def _live(rows):
    return {i: r for i, r in rows.items() if not r["archived_at"]}


def _assert_distinct(rows):
    slugs = [r["slug"] for r in rows.values()]
    assert len(slugs) == len(set(slugs))


@pytest.mark.parametrize("short,long", PAIRS)
def test_fresh_board_gives_both_departments_their_own_workspace(tmp_path, short, long):
    db = _db(tmp_path)
    depts = [_dept(short), _dept(long)]
    _sync.reseed_workspaces(db, depts, COMPANY)
    rows = _rows(db)
    assert {short, long} <= set(_live(rows))
    _assert_distinct(rows)
    _sync.reseed_workspaces(db, depts, COMPANY)  # idempotent
    assert _rows(db) == rows


@pytest.mark.parametrize("short,long", PAIRS)
def test_existing_long_row_is_not_folded_with_the_short_department(tmp_path, short, long):
    db = _db(tmp_path, workspaces=[{"id": long}])
    depts = [_dept(short), _dept(long)]
    _sync.reseed_workspaces(db, depts, COMPANY)
    rows = _rows(db)
    assert {short, long} <= set(_live(rows)), "each department keeps its own live workspace"
    assert rows[long]["slug"] == long, "the existing workspace keeps its slug"
    _assert_distinct(rows)
    _sync.reseed_workspaces(db, depts, COMPANY)  # re-run: update, never duplicate
    assert _rows(db) == rows


@pytest.mark.parametrize("short,long", PAIRS)
def test_build_order_does_not_matter(tmp_path, short, long):
    db = _db(tmp_path, workspaces=[{"id": long}])
    _sync.reseed_workspaces(db, [_dept(long), _dept(short)], COMPANY)
    rows = _rows(db)
    assert {short, long} <= set(_live(rows))
    _assert_distinct(rows)


def test_archived_row_holding_the_slug_does_not_crash_the_insert(tmp_path):
    # An archived row (any id) still owns UNIQUE(slug); the insert must pick another.
    db = _db(tmp_path, workspaces=[
        {"id": "old-billing", "name": "Retired", "slug": "billing", "archived_at": "2026-01-01"}])
    depts = [_dept("billing"), _dept("billing-finance")]
    _sync.reseed_workspaces(db, depts, COMPANY)
    rows = _rows(db)
    assert rows["old-billing"]["slug"] == "billing" and rows["old-billing"]["archived_at"]
    live = _live(rows)
    assert len(live) == 2
    _assert_distinct(rows)
    _sync.reseed_workspaces(db, depts, COMPANY)  # re-run adds nothing
    assert _rows(db) == rows


def test_archived_row_holding_the_id_does_not_crash_the_insert(tmp_path):
    db = _db(tmp_path, workspaces=[
        {"id": "billing", "name": "Retired", "slug": "billing", "archived_at": "2026-01-01"}])
    depts = [_dept("billing"), _dept("billing-finance")]
    _sync.reseed_workspaces(db, depts, COMPANY)
    rows = _rows(db)
    assert rows["billing"]["archived_at"], "the archived row stays archived"
    assert len(_live(rows)) == 2
    _assert_distinct(rows)
    _sync.reseed_workspaces(db, depts, COMPANY)
    assert _rows(db) == rows


def test_other_company_row_holding_the_slug_does_not_crash(tmp_path):
    db = _db(tmp_path, workspaces=[
        {"id": "zz-billing", "slug": "billing-finance", "company_id": "other-co"}])
    depts = [_dept("billing"), _dept("billing-finance")]
    _sync.reseed_workspaces(db, depts, COMPANY)
    rows = _rows(db)
    assert rows["zz-billing"]["company_id"] == "other-co", "never re-homed"
    assert rows["zz-billing"]["slug"] == "billing-finance", "existing slug untouched"
    assert len(_live(rows)) == 3
    _assert_distinct(rows)
    _sync.reseed_workspaces(db, depts, COMPANY)
    assert _rows(db) == rows
