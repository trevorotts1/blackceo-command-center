"""A hand-written workspace description survives the department sync byte for byte.

The sync's two workspace UPDATEs used COALESCE(NULLIF(TRIM(description), ''), ?), which
kept a hand-written description but stripped its leading and trailing spaces. They now
keep the existing text exactly, and replace it with the default only when it is NULL or
made only of spaces, tabs, newlines and carriage returns.

    python3 -m pytest scripts/test_sync_departments_description_exact.py
"""
import importlib.util
import os
import sqlite3

import pytest

_SCRIPTS = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location(
    "sync_departments_description_exact",
    os.path.join(_SCRIPTS, "sync-departments-from-build-state.py"))
_sync = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_sync)

COMPANY = {"slug": "acme", "name": "Acme", "industry": "Widgets",
           "brand_primary": "#000", "brand_accent": "#111", "brand_text": "#222"}


def _db(tmp_path, dept_id, description):
    path = str(tmp_path / "mission-control.db")
    conn = sqlite3.connect(path)
    conn.execute("""CREATE TABLE workspaces (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT UNIQUE NOT NULL,
        description TEXT, icon TEXT, company_id TEXT DEFAULT 'default',
        archived_at TEXT, archived_reason TEXT, department_group TEXT)""")
    conn.execute("CREATE TABLE tasks (id TEXT PRIMARY KEY, workspace_id TEXT, status TEXT)")
    conn.execute("""CREATE TABLE companies (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT UNIQUE NOT NULL,
        industry TEXT, config TEXT DEFAULT '{}')""")
    conn.execute("CREATE TABLE agents (id TEXT PRIMARY KEY, workspace_id TEXT)")
    conn.execute(
        "INSERT INTO workspaces (id, name, slug, company_id, description) VALUES (?,?,?,?,?)",
        (dept_id, dept_id.title(), dept_id, "acme", description))
    conn.commit()
    conn.close()
    return path


def _description(path, dept_id):
    conn = sqlite3.connect(path)
    try:
        return conn.execute("SELECT description FROM workspaces WHERE id=?",
                            (dept_id,)).fetchone()[0]
    finally:
        conn.close()


def _sync_one(path, dept_id):
    _sync.reseed_workspaces(path, [{"id": dept_id, "name": dept_id.title(),
                                    "emoji": "\U0001f4c1"}], COMPANY)


DEFAULT = "Marketing department workspace"
PADDED = [
    "  Hand written text  ",
    "\n\tkept as is\n",
    "trailing spaces   ",
    "   leading spaces",
    "line one\r\nline two \t",
]
EMPTY = ["", " ", "   ", "\t", "\n", "\r\n", " \t\n\r ", None]


@pytest.mark.parametrize("text", PADDED)
def test_padded_description_is_kept_byte_identical(tmp_path, text):
    db = _db(tmp_path, "marketing", text)
    _sync_one(db, "marketing")
    assert _description(db, "marketing") == text


@pytest.mark.parametrize("text", EMPTY)
def test_blank_or_whitespace_only_description_gets_the_default(tmp_path, text):
    db = _db(tmp_path, "marketing", text)
    _sync_one(db, "marketing")
    assert _description(db, "marketing") == DEFAULT


@pytest.mark.parametrize("text", PADDED)
def test_engine_workspace_row_keeps_its_text(tmp_path, text):
    assert "podcast" in _sync.ENGINE_WORKSPACE_IDS
    db = _db(tmp_path, "podcast", text)
    _sync_one(db, "podcast")
    assert _description(db, "podcast") == text


def test_engine_workspace_blank_description_gets_the_default(tmp_path):
    db = _db(tmp_path, "podcast", " \t\n ")
    _sync_one(db, "podcast")
    assert _description(db, "podcast") == "Podcast department workspace"
