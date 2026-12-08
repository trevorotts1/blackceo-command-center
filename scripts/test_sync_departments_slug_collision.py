"""Archived-row and alias-row contracts of the department sync (phase 6c).

Ground truth (2026-12-06 and 2026-12-08, operator Mac Mini Big Fleet Roll): Command
Center phase 6c crashed in reseed_workspaces with
`sqlite3.IntegrityError: UNIQUE constraint failed: workspaces.slug`. The cause: a
department in the build ("bugs") matched a workspace row the OPERATOR ARCHIVED; the
matcher skips archived rows, so the sync INSERTed a row whose id/slug collided with the
archived one. The rule: a build department that matches an archived row (by id, slug or
canonical alias) is NOT inserted and NOT un-archived; the row stays as the operator left it.

Aliases (billing -> billing-finance, src/lib/routing/canonical-slug.ts ALIAS_MAP) are ONE
department, so alias pairs stay one row and slugs are never rewritten.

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

# Pairs where one build id is an alias of the other: ONE department, one row.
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
        archived_at TEXT, archived_reason TEXT, department_group TEXT)""")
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
        if w.get("archived_at"):
            conn.execute("UPDATE workspaces SET archived_reason='operator' WHERE id=?", (w["id"],))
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


def _run_twice_is_stable(db, depts):
    _sync.reseed_workspaces(db, depts, COMPANY)
    first = _rows(db)
    _sync.reseed_workspaces(db, depts, COMPANY)
    assert _rows(db) == first, "a second run changes nothing"
    return first


ARCHIVED = "2026-11-13T12:08:00Z"


def test_archived_row_matching_by_id_and_slug_is_kept_archived(tmp_path, capsys):
    db = _db(tmp_path, workspaces=[
        {"id": "bugs", "slug": "bugs", "archived_at": ARCHIVED}, {"id": "marketing"}])
    before = _rows(db)
    rows = _run_twice_is_stable(db, [_dept("marketing"), _dept("bugs")])
    assert set(rows) == set(before), "no new rows"
    assert rows["bugs"] == before["bugs"], "archived row untouched, still archived"
    assert "kept archived: bugs - archived by operator, still in the build list" in capsys.readouterr().out


def test_archived_row_holding_only_the_slug_is_kept_archived(tmp_path):
    db = _db(tmp_path, workspaces=[
        {"id": "old-listings", "slug": "listings", "archived_at": ARCHIVED}])
    before = _rows(db)
    rows = _run_twice_is_stable(db, [_dept("listings")])
    assert rows == before


def test_archived_row_matching_by_alias_is_kept_archived(tmp_path):
    db = _db(tmp_path, workspaces=[
        {"id": "billing-finance", "slug": "billing-finance", "archived_at": ARCHIVED}])
    before = _rows(db)
    rows = _run_twice_is_stable(db, [_dept("billing")])
    assert rows == before, "billing is the archived billing-finance department"


def test_all_six_real_archived_departments_do_not_crash_or_insert(tmp_path):
    six = ["bugs", "client-experience-booking", "founding-member-concierge",
           "listings", "project-architecture-office", "scheduling-dispatch"]
    db = _db(tmp_path, workspaces=[{"id": d, "slug": d, "archived_at": ARCHIVED} for d in six])
    before = _rows(db)
    rows = _run_twice_is_stable(db, [_dept(d) for d in six])
    assert rows == before


@pytest.mark.parametrize("short,long", PAIRS)
def test_alias_pair_stays_one_department_and_slug_untouched(tmp_path, short, long):
    db = _db(tmp_path, workspaces=[{"id": long, "slug": long}])
    rows = _run_twice_is_stable(db, [_dept(short), _dept(long)])
    assert list(rows) == [long], "alias pair is ONE row"
    assert rows[long]["slug"] == long


@pytest.mark.parametrize("short,long", PAIRS)
def test_alias_row_under_other_slug_is_never_duplicated(tmp_path, short, long):
    db = _db(tmp_path, workspaces=[{"id": long, "slug": short}])
    rows = _run_twice_is_stable(db, [_dept(short), _dept(long)])
    assert list(rows) == [long], "alias pair is one row, no -2 row"
    assert not any(r["slug"].endswith("-2") for r in rows.values())


def test_exact_id_row_does_not_take_a_slug_another_row_holds(tmp_path):
    db = _db(tmp_path, workspaces=[
        {"id": "marketing", "slug": "mkt"},
        {"id": "old", "slug": "marketing", "archived_at": ARCHIVED}])
    rows = _run_twice_is_stable(db, [_dept("marketing")])
    assert rows["marketing"]["slug"] == "mkt" and rows["old"]["slug"] == "marketing"


def test_other_company_row_holding_the_slug_does_not_crash(tmp_path):
    db = _db(tmp_path, workspaces=[
        {"id": "zz-support", "slug": "legal", "company_id": "other-co"}])
    before = _rows(db)
    rows = _run_twice_is_stable(db, [_dept("legal")])
    assert rows == before, "other company's row untouched, nothing inserted"


def test_fresh_departments_still_insert_and_total_in_build_counts_departments(tmp_path, capsys):
    db = _db(tmp_path, workspaces=[{"id": "bugs", "slug": "bugs", "archived_at": ARCHIVED}])
    _sync.reseed_workspaces(db, [_dept("bugs"), _dept("sales"), _dept("hr")], COMPANY)
    out = capsys.readouterr().out
    assert set(_rows(db)) == {"bugs", "sales", "hr"}
    assert "inserted=2" in out and "total_in_build=3" in out
