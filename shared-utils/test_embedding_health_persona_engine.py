#!/usr/bin/env python3
"""
Tests — D6 / WS14-c: the persona index is searched with the engine IT records.

Before this change `embedding_health.py` derived the persona index's canonical
engine from the SOP store's provider (`SOP_EMBEDDING_PROVIDER`). On a box in
local Ollama mode with a correct gemini-embedding-2 persona index, the health
block reported the index as keyword-only and told the operator "this app
expects ollama" — false, and it hid the real fault (the app's python3 cannot
import google.genai). These cases flip only that.

Run:  python3 shared-utils/test_embedding_health_persona_engine.py
"""

import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import embedding_health as eh  # noqa: E402


def _make_persona_db(path, rows):
    """rows: list of (provider, model, dim)."""
    conn = sqlite3.connect(path)
    conn.execute(
        "CREATE TABLE embeddings (id TEXT PRIMARY KEY, file_path TEXT, "
        "chunk_index INTEGER, content TEXT, vector BLOB, last_updated REAL, "
        "provider TEXT, model TEXT, dim INTEGER)"
    )
    for i, (provider, model, dim) in enumerate(rows):
        conn.execute(
            "INSERT INTO embeddings (id, model, dim, provider, vector) "
            "VALUES (?,?,?,?,?)",
            (f"p{i}", model, dim, provider, b"\x00\x00\x00\x00"),
        )
    conn.commit()
    conn.close()


def _make_sop_db(path, rows):
    conn = sqlite3.connect(path)
    conn.execute(
        "CREATE TABLE sop_embeddings (sop_id TEXT PRIMARY KEY, embedding BLOB, "
        "embedding_model TEXT, embedding_dims INTEGER, embedded_at TEXT)"
    )
    for i, (model, dim) in enumerate(rows):
        conn.execute(
            "INSERT INTO sop_embeddings (sop_id, embedding_model, embedding_dims, "
            "embedded_at) VALUES (?,?,?,?)",
            (f"s{i}", model, dim, "2026-07-05T00:00:00Z"),
        )
    conn.commit()
    conn.close()


class PersonaEngineTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="emb-health-d6-")
        self.persona_db = os.path.join(self.tmp, "gemini-index.sqlite")
        self.sop_db = os.path.join(self.tmp, "mission-control.db")

    def _report(self, sop_provider="ollama", engine_available=None):
        return eh.build_report(
            sop_db=self.sop_db,
            persona_db=self.persona_db,
            sop_active_provider=sop_provider,
            sop_active_model="embeddinggemma-2:740m",
            sop_active_dims=768,
            engine_available=engine_available,
        )

    # t1 — the reported defect: local-mode SOP store, correct gemini persona index
    def test_persona_engine_comes_from_the_index_not_the_sop_provider(self):
        _make_persona_db(
            self.persona_db, [("gemini", "gemini-embedding-2", 3072)] * 4
        )
        _make_sop_db(self.sop_db, [("embeddinggemma-2:740m", 768)] * 6)
        r = self._report("ollama", engine_available=True)
        p = r["persona_index"]
        self.assertEqual(p["canonical_model"], "gemini-embedding-2")
        self.assertEqual(p["canonical_provider"], "google")
        self.assertEqual(p["canonical_dims"], 3072)
        self.assertEqual(p["foreign_provider_rows"], 0, p["notes"])
        self.assertTrue(p["semantic_ready"])
        self.assertTrue(p["searchable"])
        self.assertIsNone(r["mismatch_hint"], "no bogus 'app expects ollama' hint")
        # A persona store on Gemini and an SOP store on local Ollama IS the
        # documented split-provider design; it is reported as a split, never
        # as a keyword-only persona index.
        self.assertIn("DIFFERENT vector spaces", r["asymmetric_detail"])
        self.assertNotIn("keyword-only", r["asymmetric_detail"].split("ASYMMETRIC:")[-1][:120])

    # t2 — engine stamped by the index is what search will use (ollama index)
    def test_ollama_stamped_index_is_queried_with_ollama(self):
        _make_persona_db(
            self.persona_db, [("ollama", "embeddinggemma-2:740m", 768)] * 3
        )
        _make_sop_db(self.sop_db, [("embeddinggemma-2:740m", 768)] * 6)
        r = self._report("ollama", engine_available=True)
        p = r["persona_index"]
        self.assertEqual(p["canonical_model"], "embeddinggemma-2:740m")
        self.assertEqual(p["canonical_provider"], "ollama")
        self.assertTrue(p["searchable"])
        self.assertEqual(r["status"], "ok")

    # t3 — index intact, engine unusable: say WHICH engine is needed, keep rows truthful
    def test_unavailable_engine_names_the_engine_and_is_never_a_pass(self):
        _make_persona_db(
            self.persona_db, [("gemini", "gemini-embedding-2", 3072)] * 4
        )
        _make_sop_db(self.sop_db, [("embeddinggemma-2:740m", 768)] * 6)
        r = self._report("ollama", engine_available=False)
        p = r["persona_index"]
        self.assertTrue(p["semantic_ready"], "the index rows are intact")
        self.assertFalse(p["searchable"])
        self.assertFalse(p["engine_available"])
        need = p["needs_engine"]
        self.assertEqual(need["provider"], "google")
        self.assertEqual(need["model"], "gemini-embedding-2")
        self.assertIn("not available", need["reason"])
        self.assertNotEqual(r["status"], "ok", "an unsearchable index is not a pass")
        self.assertTrue(r["asymmetric"])
        self.assertIn("gemini-embedding-2", r["asymmetric_detail"])
        self.assertTrue(
            any("DISABLED (keyword-only)" in n for n in p["notes"]), p["notes"]
        )

    # t4 — a self-probe that hides the SDK reports unavailable (the real fault)
    def test_self_probe_reports_missing_gemini_sdk(self):
        ok, reason = eh.persona_engine_available("google")
        proc = subprocess.run(
            [sys.executable, "-c",
             "import importlib.util as u; print(u.find_spec('google.genai') is not None)"],
            capture_output=True, text=True,
        )
        has_sdk = proc.returncode == 0 and proc.stdout.strip() == "True"
        self.assertEqual(ok, has_sdk, reason)
        if not has_sdk:
            self.assertIn("google.genai", reason)

    # t4b — an unknown recorded engine is unavailable with its name, never a pass
    def test_unknown_engine_is_unavailable_by_name(self):
        ok, reason = eh.persona_engine_available("cohere")
        self.assertFalse(ok)
        self.assertIn("cohere", reason)
        ok, reason = eh.persona_engine_available(None)
        self.assertFalse(ok)
        self.assertIn("no engine", reason)

    # t5 — empty index keeps the box's target so a fresh box still reports one
    def test_empty_index_falls_back_to_the_box_target(self):
        _make_persona_db(self.persona_db, [])
        _make_sop_db(self.sop_db, [("embeddinggemma-2:740m", 768)] * 2)
        r = self._report("ollama", engine_available=True)
        p = r["persona_index"]
        self.assertEqual(p["canonical_provider"], "ollama")
        self.assertEqual(p["canonical_model"], "embeddinggemma-2:740m")
        self.assertFalse(p["semantic_ready"])

    # t6 — the line format says why, not just NO
    def test_line_format_names_engine_unavailable(self):
        _make_persona_db(
            self.persona_db, [("gemini", "gemini-embedding-2", 3072)] * 2
        )
        _make_sop_db(self.sop_db, [("embeddinggemma-2:740m", 768)] * 2)
        line = eh.format_line(self._report("ollama", engine_available=False))
        self.assertIn("engine unavailable", line)


if __name__ == "__main__":
    unittest.main(verbosity=2)
