import unittest

from version_policy import (
    PolicyError,
    canonical_version,
    parse_final_tag,
    parse_prerelease_tag,
    resolve_target,
)


class VersionPolicyTest(unittest.TestCase):
    def test_final_tag_grammar(self):
        self.assertEqual(parse_final_tag("v1.2.3"), (1, 2, 3))
        self.assertEqual(parse_final_tag("v0.0.0"), (0, 0, 0))
        self.assertIsNone(parse_final_tag("1.2.3"))
        self.assertIsNone(parse_final_tag("v1.2.3-rc.1"))
        self.assertIsNone(parse_final_tag("v01.2.3"))

    def test_prerelease_tag_grammar(self):
        self.assertEqual(parse_prerelease_tag("v1.2.3-rc.4"), (1, 2, 3, 4))
        self.assertIsNone(parse_prerelease_tag("v1.2.3"))
        self.assertIsNone(parse_prerelease_tag("v1.2.3-rc.0"))
        self.assertIsNone(parse_prerelease_tag("v1.2.3-rc.04"))
        self.assertIsNone(parse_prerelease_tag("v1.2.3-beta.1"))

    def test_symbolic_targets_use_trusted_baseline(self):
        self.assertEqual(resolve_target("patch", (1, 2, 3)), (1, 2, 4))
        self.assertEqual(resolve_target("minor", (1, 2, 3)), (1, 3, 0))
        self.assertEqual(resolve_target("major", (1, 2, 3)), (2, 0, 0))

    def test_first_release_uses_virtual_baseline(self):
        result = canonical_version("minor", [], [], [])
        self.assertEqual(result["version"], "0.1.0")
        self.assertEqual(result["tag"], "v0.1.0")
        self.assertFalse(result["recovery"])
        self.assertFalse(result["prerelease"])

    def test_highest_reachable_final_tag_is_baseline(self):
        result = canonical_version("patch", ["v1.2.3", "v1.4.0", "v2.0.0-rc.1"], [], ["v1.2.3", "v1.4.0"])
        self.assertEqual(result["version"], "1.4.1")
        self.assertEqual(result["baseline"], "1.4.0")

    def test_exact_target_must_advance_baseline(self):
        with self.assertRaises(PolicyError):
            canonical_version("1.2.3", ["v1.2.3"], [], ["v1.2.3"])
        result = canonical_version("1.2.4", ["v1.2.3"], [], ["v1.2.3"])
        self.assertEqual(result["version"], "1.2.4")

    def test_existing_source_tag_recovers_same_identity(self):
        result = canonical_version("patch", ["v1.2.3"], ["v1.2.3"], ["v1.2.3"], run_attempt=2)
        self.assertEqual(result["version"], "1.2.3")
        self.assertTrue(result["recovery"])
        with self.assertRaises(PolicyError):
            canonical_version(
                "1.2.4", ["v1.2.3"], ["v1.2.3"], ["v1.2.3"], run_attempt=2
            )

    def test_new_dispatch_cannot_silently_reuse_an_existing_release(self):
        with self.assertRaises(PolicyError):
            canonical_version("patch", ["v1.2.3"], ["v1.2.3"], ["v1.2.3"], run_attempt=1)

    def test_recovery_cannot_regress_below_baseline(self):
        with self.assertRaises(PolicyError):
            canonical_version(
                "patch", ["v1.2.3", "v2.0.0"], ["v1.2.3"], ["v1.2.3", "v2.0.0"], run_attempt=2
            )

    def test_tag_owned_by_another_source_fails(self):
        with self.assertRaises(PolicyError):
            canonical_version("patch", ["v1.2.3"], [], ["v1.2.3", "v1.2.4"])

    def test_multiple_source_tags_fail(self):
        with self.assertRaises(PolicyError):
            canonical_version("patch", ["v1.2.3", "v1.2.4"], ["v1.2.3", "v1.2.4"], ["v1.2.3", "v1.2.4"])


class PrereleasePolicyTest(unittest.TestCase):
    def test_rc_symbolic_cuts_next_final_and_starts_at_one(self):
        result = canonical_version("rc", ["v1.4.0"], [], ["v1.4.0"])
        self.assertEqual(result["version"], "1.4.1-rc.1")
        self.assertEqual(result["tag"], "v1.4.1-rc.1")
        self.assertTrue(result["prerelease"])

    def test_rc_sequence_advances_from_reachable_prereleases(self):
        result = canonical_version(
            "rc",
            ["v1.4.0", "v1.4.1-rc.1", "v1.4.1-rc.2"],
            [],
            ["v1.4.0", "v1.4.1-rc.1", "v1.4.1-rc.2"],
        )
        self.assertEqual(result["version"], "1.4.1-rc.3")

    def test_rc_sequence_ignores_other_bases(self):
        result = canonical_version(
            "rc",
            ["v1.4.0", "v1.4.1-rc.1", "v1.5.0-rc.7"],
            [],
            ["v1.4.0", "v1.4.1-rc.1", "v1.5.0-rc.7"],
        )
        self.assertEqual(result["version"], "1.4.1-rc.2")

    def test_prerelease_does_not_advance_final_baseline(self):
        baseline = canonical_version(
            "patch", ["v1.4.0", "v1.4.1-rc.3"], [], ["v1.4.0", "v1.4.1-rc.3"]
        )
        self.assertEqual(baseline["baseline"], "1.4.0")
        self.assertEqual(baseline["version"], "1.4.1")

    def test_exact_prerelease_must_exceed_final_base(self):
        result = canonical_version("2.0.0-rc.1", ["v1.4.0"], [], ["v1.4.0"])
        self.assertEqual(result["version"], "2.0.0-rc.1")
        with self.assertRaises(PolicyError):
            canonical_version("1.4.0-rc.1", ["v1.4.0"], [], ["v1.4.0"])
        with self.assertRaises(PolicyError):
            canonical_version("1.2.0-rc.1", ["v1.4.0"], [], ["v1.4.0"])

    def test_prerelease_requires_unreleased_source(self):
        with self.assertRaises(PolicyError):
            canonical_version("rc", ["v1.4.0"], ["v1.4.0"], ["v1.4.0"])

    def test_final_from_unreleased_source_ignores_other_prereleases(self):
        # Pre-release tags in history never gate a final release; only the
        # dispatched source's own tags decide the mutual exclusion.
        result = canonical_version(
            "patch", ["v1.4.0", "v1.4.1-rc.1"], [], ["v1.4.0", "v1.4.1-rc.1"]
        )
        self.assertEqual(result["version"], "1.4.1")
        self.assertFalse(result["prerelease"])

    def test_source_with_both_tag_kinds_fails(self):
        with self.assertRaises(PolicyError):
            canonical_version(
                "patch",
                ["v1.4.0", "v1.4.1", "v1.4.1-rc.1"],
                ["v1.4.1", "v1.4.1-rc.1"],
                ["v1.4.0", "v1.4.1", "v1.4.1-rc.1"],
                run_attempt=2,
            )

    def test_prerelease_recovery_reuses_same_identity(self):
        result = canonical_version(
            "rc",
            ["v1.4.0", "v1.4.1-rc.2"],
            ["v1.4.1-rc.2"],
            ["v1.4.0", "v1.4.1-rc.2"],
            run_attempt=2,
        )
        self.assertEqual(result["version"], "1.4.1-rc.2")
        self.assertTrue(result["recovery"])
        self.assertTrue(result["prerelease"])

    def test_prerelease_recovery_requires_rerun(self):
        with self.assertRaises(PolicyError):
            canonical_version(
                "rc",
                ["v1.4.0", "v1.4.1-rc.2"],
                ["v1.4.1-rc.2"],
                ["v1.4.0", "v1.4.1-rc.2"],
                run_attempt=1,
            )

    def test_prerelease_recovery_below_baseline_fails(self):
        with self.assertRaises(PolicyError):
            canonical_version(
                "rc",
                ["v1.4.0", "v1.3.0-rc.1"],
                ["v1.3.0-rc.1"],
                ["v1.4.0", "v1.3.0-rc.1"],
                run_attempt=2,
            )

    def test_prerelease_collision_fails(self):
        with self.assertRaises(PolicyError):
            canonical_version("1.4.1-rc.2", ["v1.4.0"], [], ["v1.4.0", "v1.4.1-rc.2"])


if __name__ == "__main__":
    unittest.main()
