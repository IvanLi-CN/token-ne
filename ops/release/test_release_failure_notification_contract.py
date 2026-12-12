#!/usr/bin/env python3
"""Guard the release failure notification contract.

Every expected-success workflow must be classified exactly once, and the
notifier surface inside `release.yml` must keep its sidecar shape. The contract
fails when a workflow is added without classification, when a workflow is both
notified and excluded, or when the notifier starts carrying a secret.
"""

from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CONTRACT = ROOT / ".github" / "release-failure-notification.json"
WORKFLOWS = ROOT / ".github" / "workflows"
RELEASE = WORKFLOWS / "release.yml"

CONTRACT_CLASSES = {"release-identity", "generic", "excluded"}


def workflow_names() -> set[str]:
    names: set[str] = set()
    for path in sorted(WORKFLOWS.glob("*.yml")):
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.startswith("name:"):
                names.add(line.split(":", 1)[1].strip())
                break
    return names


def contract() -> dict[str, object]:
    return json.loads(CONTRACT.read_text(encoding="utf-8"))


def job_block(source: str, name: str) -> str:
    match = re.search(rf"^  {re.escape(name)}:$", source, re.MULTILINE)
    if match is None:
        raise AssertionError(f"release.yml has no job {name}")
    start = match.end()
    following = re.search(r"^  [a-z][a-z0-9-]*:$", source[start:], re.MULTILINE)
    return source[start:] if following is None else source[start:start + following.start()]


class ReleaseFailureNotificationContract(unittest.TestCase):
    def test_transport_selection_is_recorded(self):
        selection = contract()["transport_selection"]
        self.assertTrue(selection["selection_evidence"])
        self.assertTrue(selection["transport_owner"])
        self.assertTrue(selection["configuration_owner"])
        self.assertEqual([], selection["required_secrets"])
        self.assertFalse(selection["external_notifier"])

    def test_every_workflow_is_classified_once(self):
        declared = contract()["expected_success_workflows"]
        seen: dict[str, str] = {}
        for entry in declared:
            self.assertIn(entry["class"], CONTRACT_CLASSES)
            self.assertNotIn(entry["workflow"], seen, f"{entry['workflow']} classified twice")
            seen[entry["workflow"]] = entry["class"]
        missing = sorted(workflow_names() - set(seen))
        self.assertEqual([], missing, "workflows without a failure-notification class")

    def test_excluded_workflows_are_not_notified(self):
        data = contract()
        excluded = set(data["excluded_workflows"])
        notified = {entry["workflow"] for entry in data["expected_success_workflows"] if entry["class"] != "excluded"}
        self.assertEqual(set(), excluded & notified)

    def test_notifier_is_a_sidecar_without_secrets(self):
        data = contract()
        self.assertEqual(["release"], data["notifier_workflows"])
        source = RELEASE.read_text(encoding="utf-8")
        for name in ("failure-context", "notify-failure"):
            block = job_block(source, name)
            self.assertNotIn("secrets.", block, f"{name} must not read secrets")
            self.assertNotIn("actions/checkout@", block, f"{name} must not execute caller code")


if __name__ == "__main__":
    unittest.main()
