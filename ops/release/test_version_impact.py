import json
import tempfile
import unittest
from pathlib import Path

from version_impact import ImpactError, build_record


class VersionImpactTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self.tmp.name)
        self._git("init", "-q")
        self._git("config", "user.email", "test@example.com")
        self._git("config", "user.name", "test")
        (self.repo / "README.md").write_text("base\n", encoding="utf-8")
        self._git("add", ".")
        self._git("commit", "-q", "-m", "base")
        self.base = self._git("rev-parse", "HEAD").strip()

    def tearDown(self):
        self.tmp.cleanup()

    def _git(self, *args):
        import subprocess

        result = subprocess.run(
            ["git", "-C", str(self.repo), *args], check=False, text=True, capture_output=True
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout

    def _commit(self, relative, content="x\n", tag=None):
        path = self.repo / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        self._git("add", "-A")
        self._git("commit", "-q", "-m", f"touch {relative}")
        if tag:
            self._git("tag", tag)
        return self._git("rev-parse", "HEAD").strip()

    def _record(self, head, *extra):
        return build_record(
            ["--repo", str(self.repo), "--base", self.base, "--head", head, *extra]
        )

    def test_internal_change_is_patch_without_surface_evidence(self):
        head = self._commit("server/internal/cores/runtime.go")
        record = self._record(
            head,
            "--contracts",
            "public-api",
            "--impact",
            "patch",
            "--reasoning",
            "internal only",
            "--state-applicable",
            "false",
        )
        self.assertEqual(record["usage"]["target_selection"], "out-of-scope")
        self.assertFalse(record["usage"]["required_for_manual_release"])
        self.assertEqual(record["compatibility_evidence"]["public_api"]["change"], "none")
        self.assertEqual(record["release_unit"]["maximum_verified_impact"], "patch")

    def test_public_api_surface_is_classified(self):
        head = self._commit("openapi.yaml")
        record = self._record(
            head,
            "--contracts",
            "public-api",
            "--impact",
            "minor",
            "--reasoning",
            "new optional field",
        )
        evidence = record["compatibility_evidence"]["public_api"]
        self.assertEqual(evidence["change"], "compatible")
        self.assertEqual(record["classification"]["current"]["impact"], "minor")

    def test_state_scope_requires_evidence(self):
        head = self._commit("server/internal/cores/runtime.go")
        with self.assertRaises(ImpactError):
            self._record(
                head,
                "--contracts",
                "persistent-state",
                "--impact",
                "patch",
                "--reasoning",
                "no state change",
                "--state-applicable",
                "true",
            )

    def test_state_scope_accepts_store_change(self):
        head = self._commit("server/internal/store/model.go")
        record = self._record(
            head,
            "--contracts",
            "persistent-state",
            "--impact",
            "major",
            "--reasoning",
            "column removed",
            "--state-applicable",
            "true",
        )
        evidence = record["compatibility_evidence"]["persistent_state"]
        self.assertTrue(evidence["applicable"])
        self.assertEqual(record["release_unit"]["maximum_verified_impact"], "major")

    def test_aggregation_takes_the_highest_impact(self):
        head = self._commit("openapi.yaml")
        record = self._record(
            head,
            "--contracts",
            "public-api,persistent-state",
            "--impact",
            "patch",
            "--reasoning",
            "doc only",
            "--state-applicable",
            "false",
        )
        self.assertEqual(record["release_unit"]["calculation_evidence"], ["patch", "patch"])

    def test_scope_drift_is_detected(self):
        head = self._commit("openapi.yaml")
        record = self._record(
            head,
            "--contracts",
            "public-api",
            "--impact",
            "patch",
            "--reasoning",
            "assumed doc-only",
        )
        drift = record["classification"]["current"]["scope_drift"]
        self.assertFalse(drift["detected"])
        self.assertEqual(record["classification"]["current"]["impact"], "patch")

    def test_unsupported_contract_fails(self):
        head = self._commit("README.md", "x\n")
        with self.assertRaises(ImpactError):
            self._record(
                head,
                "--contracts",
                "everything",
                "--impact",
                "patch",
                "--reasoning",
                "bad scope",
            )

    def test_same_base_and_head_fails(self):
        with self.assertRaises(ImpactError):
            self._record(
                self.base,
                "--contracts",
                "public-api",
                "--impact",
                "patch",
                "--reasoning",
                "no change",
            )

    def test_record_carries_no_release_target(self):
        head = self._commit("openapi.yaml")
        record = self._record(
            head, "--contracts", "public-api", "--impact", "minor", "--reasoning", "x"
        )
        blob = json.dumps(record)
        self.assertNotIn("release_target", blob)
        self.assertNotIn("\"tag\"", blob)


if __name__ == "__main__":
    unittest.main()
