"""What the real Skill 87 sends Command Center, built by its own code. No network, browser or CRM.

usage: build.py <openclaw-onboarding checkout> < {"job":..., "locationName":...}
prints {"page":body, "folder":body, "draftIntent":exact string} as ascii JSON.
Each send is cut off at the point it would leave the box.
"""
import importlib.util
import json
import os
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

root = Path(sys.argv[1]).resolve()
skill = root / "87-ad-to-text-system"
sys.path.insert(0, str(skill))
given = json.load(sys.stdin)
job = given["job"]
state = Path(tempfile.mkdtemp()).resolve()
os.environ.update(HOME=str(state), OWNER_APPROVAL_STATE_DIR=str(state / "asked"),
                  LAUNCH_APPROVAL_STORE=str(state), AD_TO_TEXT_GUARD_URL="https://private.example.test/v1/guard")

import connection
from crm import approval, page_evidence, plan as plans, skill44, workflow_folder


class Sent(Exception):
    pass


def stop(*args, **_):
    raise Sent(args[-1])


def sent(call):
    try:
        call()
    except Sent as caught:
        return caught.args[0]
    raise SystemExit("Skill 87 sent nothing")


plan = plans.install_plan({**job, "fence": "fence"}, "<p>page</p>")

# Page approval: crm.page_evidence.review(), with only the live render of the draft left out.
facts = {"locationId": plan["locationId"], "pageId": "page1", "url": plan["url"], "pageContentDigest": "a" * 64}
_, evidence = page_evidence.binding(state, *facts.values())
evidence.mkdir(parents=True)
(evidence / "review.json").write_text(json.dumps(facts))
asking = page_evidence._shared("owner_approval", "owner_approval", "owner_approval.py")
with patch.object(asking, "_call", stop), patch.object(page_evidence, "_check_draft"):
    page = sent(lambda: page_evidence.review(evidence / "review.json"))

    # Folder approval: the seven fields through the installed `request` command (crm/INPUTS.md).
    fields = workflow_folder.request_fields({"locationId": plan["locationId"], "locationName": given["locationName"]})
    folder = sent(lambda: asking.main(["request"] + [
        part for key, value in fields.items() for part in ("--" + key.replace("_", "-"), value)]))

# Draft approval: the shipped templates, compiled and sent by the installer's own reader.
spec = importlib.util.spec_from_file_location("samples", skill / "crm/tests/test_templates.py")
samples = importlib.util.module_from_spec(spec)
spec.loader.exec_module(samples)
used, compile_draft = [], skill44.compile_draft
with patch.object(skill44, "compile_draft", lambda *a: used.append(a) or compile_draft(*a)):
    samples.compile_sample(plan)
    client, _, bindings = used[0]
    intent = skill44.approval_intent(client, plan, {**bindings, "translationReceipt": "receipt"})
captured = []
with patch.object(connection, "post", lambda action, data, **_: captured.append(data["intent"])):
    try:
        approval.decision(plan, intent)
    except Exception:
        pass  # no answer was given, so decision() refuses; the bytes it sent are captured
print(json.dumps({"page": page, "folder": folder, "draftIntent": captured[0]}, indent=1))
