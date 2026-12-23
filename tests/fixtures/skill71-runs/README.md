# Skill 71 runs: Item 26 acceptance fixtures

Event files in the frozen run-events format (schema v1.0), shaped like
the real transports:

- `client-a/runs.jsonl`, `client-b/runs.jsonl`: a fleet-contabo style
  mount tree (`<mount-root>/<client-slug>/runs.jsonl`). Import with
  `scripts/import-skill71-runs.ts --mount-root <this directory's parent>`.
- `pushed-hostinger.jsonl`: the lines a fleet-hostinger box would POST
  to `/api/skill-runs/ingest` (importable through the file transport for
  the same assertions).
- `look.jsonl`: three runs with a look (below). It sits beside the mount
  tree, so `--mount-root` does not pick it up.
- `stage-contract.json`: the `stage_order` of Skill 71's stage contract,
  copied from the commit it names.
  `tests/unit/skill71-runs-stage-list.test.ts` compares it with
  `SKILL71_STAGE_ORDER`. Set `CC_SKILL71_STAGE_CONTRACT_PATH` to the real
  `references/stage-contract.json` to compare against that instead. When the
  contract's order changes, copy it here again.

## The five runs

1. **Complete** (client-a, fleet-contabo): 13 of the 15 stages closed,
   `report_generated` overall `complete`, review mode `INDEPENDENT`,
   one cost block (kie, 42.0 credits on `image-generation-qc`).
   Expect: panel row shows 13/15, complete, no review flag, cost shown.
2. **Blocked at image-generation-qc** (client-a, fleet-contabo): seven
   stages closed, then a `stage_blocked` with one named failure line.
   Expect: blocked stage named in red; failure line visible in detail.
3. **Self-reviewed test run** (client-a, fleet-contabo): `test_run:
   true`, three stages closed, report overall `test-run`, review mode
   `SELF-REVIEWED`. Expect: TEST RUN chip and the red SELF-REVIEWED
   flag; the panel's self-reviewed banner counts it.
4. **Pushed fleet-hostinger run** (client-c): the `intake` stage_closed
   line appears **twice, byte-identical**. Expect: ingestion inserts it
   once and reports one duplicate; the run shows 2 stages closed.
5. **Client B's run** (client-b, fleet-contabo): exists only in
   client-b's file. Expect: filtering the API/panel by client-a never
   surfaces it; it appears under client-b with review mode `UNKNOWN`
   (amber flag).

Re-importing everything a second time must change nothing: zero new
events inserted, all lines reported as duplicates.

## The look (`look.jsonl`)

Skill 71's look is the item `visual-check` on a stage. It uses the item
events that already exist, with no new field: **one `item_blocked` for each
failed round** (its `failures` are the lines still failing), and one
`item_closed` when the look passes. The third failed round stops the page.

6. **Passed look**: the `design-board` stage closed, one failed round, then a
   pass. Expect: "Look: passed".
7. **Second round**: one failed round. Expect: "Look: round 2 of 3".
8. **Blocked look**: three failed rounds. Expect: "Look: blocked" in red, the
   last round's lines in the detail, and the run's board card in `blocked`.

The run's board card is the one whose ingest `Ref:` line is the run id
(`source_ref` on `POST /api/tasks/ingest`), or the one whose dispatched
artifact folder holds the run folder.
