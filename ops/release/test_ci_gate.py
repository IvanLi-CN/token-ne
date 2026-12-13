#!/usr/bin/env python3
"""Regression tests for the release CI gate.

The defect these guard: `release.yml` shares job names with `ci.yml`. Reading
`commits/{sha}/check-runs` by name let a failed release's own skipped jobs
shadow the successful `ci` jobs, locking every later dispatch. The gate must
read only the `ci` workflow run for the source SHA and take its check list from
`.github/quality-gates.json`.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import re
import shlex
import subprocess
import tempfile
import unittest
import unittest.mock
from pathlib import Path

from ci_gate import (
    GateError,
    GhCli,
    check_failures,
    ci_run_jobs,
    cli,
    job_state,
    latest_ci_run,
    load_required_checks,
    page_items,
    run_jobs_path,
    source_failures,
    verify,
    workflow_runs_path,
)

ROOT = Path(__file__).resolve().parents[2]
QUALITY_GATES = ROOT / ".github" / "quality-gates.json"
CI_WORKFLOW = ROOT / ".github" / "workflows" / "ci.yml"
RELEASE_WORKFLOW = ROOT / ".github" / "workflows" / "release.yml"
REPO = "IvanLi-CN/token-ne"
SHA = "0123456789abcdef0123456789abcdef01234567"


def job(
    name: str,
    status: str = "completed",
    conclusion: str | None = "success",
    started: str = "2026-12-13T03:47:50Z",
    ident: int = 1,
) -> dict[str, object]:
    return {
        "name": name,
        "status": status,
        "conclusion": conclusion,
        "started_at": started,
        "id": ident,
    }


def run(
    ident: int = 100,
    sha: str = SHA,
    path: str = ".github/workflows/ci.yml",
    created: str = "2026-12-13T03:40:00Z",
) -> dict[str, object]:
    return {"id": ident, "head_sha": sha, "path": path, "created_at": created}


def runs_page(*runs: dict[str, object]) -> list[dict[str, object]]:
    return [{"total_count": len(runs), "workflow_runs": list(runs)}]


def jobs_page(*jobs: dict[str, object]) -> list[dict[str, object]]:
    return [{"total_count": len(jobs), "jobs": list(jobs)}]


def check_runs_page(*checks: dict[str, object]) -> list[list[dict[str, object]]]:
    return [[{"total_count": len(checks), "check_runs": list(checks)}]]


def check_run(name: str, conclusion: str, started: str) -> dict[str, object]:
    return {
        "name": name,
        "status": "completed",
        "conclusion": conclusion,
        "started_at": started,
    }


def check_runs_path(sha: str = SHA) -> str:
    return f"repos/{REPO}/commits/{sha}/check-runs?per_page=100"


class FakeApi:
    def __init__(self, payloads: dict[str, object]):
        self.payloads = payloads
        self.calls: list[str] = []

    def get(self, path: str) -> object:
        self.calls.append(path)
        if path not in self.payloads:
            raise AssertionError(f"unexpected API request: {path}")
        return self.payloads[path]


def git(repo: Path, *args: str) -> str:
    result = subprocess.run(
        ["git", "-C", str(repo), *args],
        check=True,
        text=True,
        capture_output=True,
    )
    return result.stdout.strip()


def commit(repo: Path, message: str) -> str:
    (repo / "file.txt").write_text(message, encoding="utf-8")
    git(repo, "add", "file.txt")
    git(repo, "commit", "-q", "-m", message)
    return git(repo, "rev-parse", "HEAD")


def init_repo(repo: Path) -> str:
    repo.mkdir(parents=True)
    git(repo, "init", "-q", "-b", "main")
    git(repo, "config", "user.email", "test@example.com")
    git(repo, "config", "user.name", "test")
    return commit(repo, "initial")


def set_origin_main(repo: Path, sha: str) -> None:
    git(repo, "update-ref", "refs/remotes/origin/main", sha)


class FakeGh:
    """A `gh` executable that serves queued payloads and records each call."""

    def __init__(
        self,
        root: Path,
        responses: list[str],
        *,
        exit_code: int = 0,
        stderr: str = "",
    ) -> None:
        self.root = root
        self.exit_code = exit_code
        self.calls = root / "calls.log"
        self.counter = root / "counter"
        self.script = root / "bin" / "gh"
        self._write(responses, stderr)

    def _write(self, responses: list[str], stderr: str) -> None:
        self.script.parent.mkdir(parents=True, exist_ok=True)
        lines = [
            "#!/usr/bin/env bash",
            "set -u",
            f"printf '%s\\n' \"$*\" >> {shlex.quote(str(self.calls))}",
            f"count=0; [ -f {shlex.quote(str(self.counter))} ] && "
            f"count=$(cat {shlex.quote(str(self.counter))})",
            "count=$((count + 1))",
            f"printf '%s\\n' \"$count\" > {shlex.quote(str(self.counter))}",
        ]
        if self.exit_code != 0:
            lines.append(f"printf '%s\\n' {shlex.quote(stderr or 'boom')} >&2")
            lines.append(f"exit {self.exit_code}")
        else:
            lines.append('case "$count" in')
            for index, payload in enumerate(responses, start=1):
                path = self.root / f"response-{index}.json"
                path.write_text(payload, encoding="utf-8")
                lines.append(f"  {index}) cat {shlex.quote(str(path))} ;;")
            lines.append("  *) echo 'unexpected gh call' >&2; exit 9 ;;")
            lines.append("esac")
            lines.append("exit 0")
        self.script.write_text("\n".join(lines) + "\n", encoding="utf-8")
        self.script.chmod(0o755)

    def env(self) -> dict[str, str]:
        return {"PATH": f"{self.script.parent}{os.pathsep}{os.environ['PATH']}"}

    def invocation_count(self) -> int:
        if not self.counter.exists():
            return 0
        return int(self.counter.read_text(encoding="utf-8").strip())


class CiGateTest(unittest.TestCase):
    def setUp(self) -> None:
        self.required = load_required_checks(QUALITY_GATES)

    def test_foreign_workflow_skipped_check_cannot_poison_a_passing_ci_run(self):
        api = FakeApi(
            {
                workflow_runs_path(REPO, SHA): runs_page(run()),
                run_jobs_path(REPO, 100): jobs_page(
                    *(job(name) for name in self.required)
                ),
                check_runs_path(): check_runs_page(
                    check_run("web", "skipped", "2026-12-13T03:50:41Z"),
                    check_run("core", "skipped", "2026-12-13T03:50:41Z"),
                ),
            }
        )
        _, jobs = ci_run_jobs(api, REPO, SHA)
        self.assertEqual([], check_failures(self.required, jobs))
        self.assertEqual(
            [],
            [call for call in api.calls if "check-runs" in call],
            "the gate must never consult check-runs",
        )

    def test_foreign_workflow_skipped_check_cannot_satisfy_a_missing_ci_job(self):
        api = FakeApi(
            {
                workflow_runs_path(REPO, SHA): runs_page(run()),
                run_jobs_path(REPO, 100): jobs_page(
                    *(job(name) for name in self.required if name != "web")
                ),
                check_runs_path(): check_runs_page(
                    check_run("web", "skipped", "2026-12-13T03:50:41Z")
                ),
            }
        )
        _, jobs = ci_run_jobs(api, REPO, SHA)
        self.assertEqual(["CI check web: missing"], check_failures(self.required, jobs))

    def test_foreign_workflow_success_check_cannot_satisfy_a_running_ci_job(self):
        api = FakeApi(
            {
                workflow_runs_path(REPO, SHA): runs_page(run()),
                run_jobs_path(REPO, 100): jobs_page(
                    *(
                        job(name)
                        if name != "web"
                        else job("web", status="in_progress", conclusion=None)
                        for name in self.required
                    )
                ),
                check_runs_path(): check_runs_page(
                    check_run("web", "success", "2026-12-13T03:51:41Z")
                ),
            }
        )
        _, jobs = ci_run_jobs(api, REPO, SHA)
        self.assertEqual(
            ["CI check web: in_progress"], check_failures(self.required, jobs)
        )

    def test_failed_ci_job_reports_the_expected_state(self):
        jobs = [job(name) for name in self.required]
        jobs.append(job("web", conclusion="failure", ident=2))
        self.assertEqual(
            ["CI check web: completed:failure"], check_failures(self.required, jobs)
        )

    def test_newer_run_attempt_wins_over_started_at(self):
        older = job(
            "web",
            status="in_progress",
            conclusion=None,
            started="2026-12-13T04:00:00Z",
            ident=9,
        )
        older["run_attempt"] = 1
        newer = job("web", started="2026-12-13T03:00:00Z", ident=1)
        newer["run_attempt"] = 2
        self.assertEqual([], check_failures(["web"], [older, newer]))

    def test_latest_ci_run_wins_and_fails_closed_while_running(self):
        api = FakeApi(
            {
                workflow_runs_path(REPO, SHA): runs_page(
                    run(ident=100, created="2026-12-13T03:40:00Z"),
                    run(ident=200, created="2026-12-13T03:55:00Z"),
                ),
                run_jobs_path(REPO, 100): jobs_page(
                    *(job(name) for name in self.required)
                ),
                run_jobs_path(REPO, 200): jobs_page(
                    *(
                        job(name)
                        if name != "web"
                        else job("web", status="in_progress", conclusion=None)
                        for name in self.required
                    )
                ),
            }
        )
        run_info, jobs = ci_run_jobs(api, REPO, SHA)
        self.assertEqual(200, run_info["id"] if run_info else None)
        self.assertEqual(
            ["CI check web: in_progress"], check_failures(self.required, jobs)
        )
        self.assertIn(run_jobs_path(REPO, 200), api.calls)
        self.assertNotIn(run_jobs_path(REPO, 100), api.calls)

    def test_runs_from_other_commits_or_workflows_are_ignored(self):
        decoys = [
            run(ident=1, sha="b" * 40),
            run(ident=2, path=".github/workflows/release.yml"),
        ]
        self.assertIsNone(latest_ci_run(decoys, SHA))
        chosen = latest_ci_run([*decoys, run(ident=3)], SHA)
        self.assertEqual(3, chosen["id"] if chosen else None)

    def test_missing_ci_run_reports_every_required_check_as_missing(self):
        api = FakeApi({workflow_runs_path(REPO, SHA): runs_page()})
        _, jobs = ci_run_jobs(api, REPO, SHA)
        failures = check_failures(self.required, jobs)
        self.assertEqual(len(self.required), len(failures))
        self.assertTrue(all(failure.endswith(": missing") for failure in failures))
        self.assertEqual([workflow_runs_path(REPO, SHA)], api.calls)

    def test_gate_queries_the_ci_workflow_by_sha(self):
        self.assertEqual(
            f"repos/{REPO}/actions/workflows/ci.yml/runs"
            f"?head_sha={SHA}&per_page=100",
            workflow_runs_path(REPO, SHA),
        )
        self.assertEqual(
            f"repos/{REPO}/actions/runs/100/jobs?per_page=100",
            run_jobs_path(REPO, 100),
        )

    def test_job_state_without_conclusion_is_the_status(self):
        self.assertEqual("completed:success", job_state(job("web")))
        self.assertEqual(
            "in_progress", job_state(job("web", status="in_progress", conclusion=None))
        )


class RequiredChecksTest(unittest.TestCase):
    def test_required_checks_are_read_from_the_quality_gates_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "quality-gates.json"
            path.write_text(
                json.dumps({"required_checks": ["web"]}), encoding="utf-8"
            )
            self.assertEqual(["web"], load_required_checks(path))

    def test_invalid_quality_gates_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "quality-gates.json"
            for document in (
                {},
                [],
                None,
                "web",
                {"required_checks": []},
                {"required_checks": ["web", "web"]},
            ):
                path.write_text(json.dumps(document), encoding="utf-8")
                with self.assertRaises(GateError):
                    load_required_checks(path)

    def test_verify_uses_the_declared_list_and_the_ci_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo_path = Path(tmp) / "repo"
            head = init_repo(repo_path)
            set_origin_main(repo_path, head)
            gates = Path(tmp) / "quality-gates.json"
            gates.write_text(
                json.dumps({"required_checks": ["web"]}), encoding="utf-8"
            )
            api = FakeApi(
                {
                    workflow_runs_path(REPO, head): runs_page(run(ident=7, sha=head)),
                    run_jobs_path(REPO, 7): jobs_page(
                        job("web"), job("core", conclusion="failure")
                    ),
                }
            )
            self.assertEqual(
                [],
                verify(
                    REPO,
                    head,
                    "refs/heads/main",
                    head,
                    False,
                    repo_path,
                    gates,
                    api=api,
                ),
            )

    def test_quality_gates_match_the_ci_workflow_jobs(self):
        gates = json.loads(QUALITY_GATES.read_text(encoding="utf-8"))
        jobs_source = CI_WORKFLOW.read_text(encoding="utf-8").split("\njobs:", 1)[1]
        jobs = set(
            re.findall(
                r"^  ([a-z][a-z0-9-]*):$",
                jobs_source,
                re.MULTILINE,
            )
        )
        self.assertEqual(
            jobs,
            set(gates["required_checks"]) | set(gates["informational_checks"]),
        )

    def test_ci_workflow_jobs_do_not_override_display_names(self):
        jobs_source = CI_WORKFLOW.read_text(encoding="utf-8").split("\njobs:", 1)[1]
        names = re.findall(r"^  ([a-z][a-z0-9-]*):$", jobs_source, re.MULTILINE)
        self.assertTrue(names)
        for name in names:
            match = re.search(
                rf"^  {re.escape(name)}:$\n(.*?)(?=^  [a-z][a-z0-9-]*:$|\Z)",
                jobs_source,
                re.MULTILINE | re.DOTALL,
            )
            self.assertIsNotNone(match, name)
            block = match.group(0) if match else ""
            self.assertNotRegex(
                block,
                r"^    name:",
                f"ci.yml job {name} overrides its display name; the gate matches "
                "API job names, so the quality-gates sync must account for it",
            )


class SourceGateTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.repo = Path(self.tmp.name) / "repo"
        self.first = init_repo(self.repo)
        self.second = commit(self.repo, "second")
        set_origin_main(self.repo, self.second)

    def test_current_main_source_passes(self):
        self.assertEqual(
            [],
            source_failures(
                self.repo, "refs/heads/main", self.second, self.second, False
            ),
        )

    def test_release_must_run_on_main(self):
        failures = source_failures(
            self.repo, "refs/heads/topic", self.second, self.second, False
        )
        self.assertEqual(
            ["release ref must be refs/heads/main, got refs/heads/topic"], failures
        )

    def test_head_must_match_the_release_source(self):
        failures = source_failures(
            self.repo, "refs/heads/main", self.first, self.second, False
        )
        self.assertEqual(
            [f"HEAD {self.second} does not match release source {self.first}"],
            failures,
        )

    def test_origin_main_must_match_the_release_source(self):
        failures = source_failures(
            self.repo, "refs/heads/main", self.second, self.first, False
        )
        self.assertEqual(
            [f"origin/main {self.second} does not match release source {self.first}"],
            failures,
        )

    def test_recovery_source_must_be_an_ancestor_of_origin_main(self):
        self.assertEqual(
            [],
            source_failures(
                self.repo, "refs/heads/main", self.second, self.first, True
            ),
        )
        self.assertEqual(
            [],
            source_failures(
                self.repo, "refs/heads/main", self.second, self.second, True
            ),
        )
        tree = git(self.repo, "rev-parse", "HEAD^{tree}")
        divergent = git(self.repo, "commit-tree", tree, "-m", "divergent")
        self.assertEqual(
            [f"recovery source {divergent} is not an ancestor of origin/main"],
            source_failures(
                self.repo, "refs/heads/main", self.second, divergent, True
            ),
        )


class GhCliTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def test_gh_cli_flattens_every_slurped_page(self):
        fake = FakeGh(
            self.root,
            [
                json.dumps(
                    [
                        {"total_count": 2, "jobs": [job("web")]},
                        {"total_count": 2, "jobs": [job("core")]},
                    ]
                )
            ],
        )
        with unittest.mock.patch.dict(os.environ, fake.env()):
            payload = GhCli().get(run_jobs_path(REPO, 7))
        self.assertEqual(
            ["web", "core"],
            [item["name"] for item in page_items(payload, "jobs")],
        )
        self.assertEqual(1, fake.invocation_count())

    def test_gh_cli_failure_is_a_gate_error(self):
        fake = FakeGh(self.root, [], exit_code=3, stderr="boom")
        with unittest.mock.patch.dict(os.environ, fake.env()):
            with self.assertRaises(GateError) as caught:
                GhCli().get(run_jobs_path(REPO, 7))
        self.assertIn("gh api", str(caught.exception))
        self.assertIn("boom", str(caught.exception))

    def test_gh_cli_invalid_json_is_a_gate_error(self):
        fake = FakeGh(self.root, ["{not json"])
        with unittest.mock.patch.dict(os.environ, fake.env()):
            with self.assertRaises(GateError) as caught:
                GhCli().get(run_jobs_path(REPO, 7))
        self.assertIn("invalid JSON", str(caught.exception))


class CliTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.repo = self.root / "repo"
        self.head = init_repo(self.repo)
        set_origin_main(self.repo, self.head)
        self.gates = self.root / "quality-gates.json"
        self.gates.write_text(
            json.dumps({"required_checks": ["web", "core"]}), encoding="utf-8"
        )

    def arguments(self, ref: str = "refs/heads/main") -> list[str]:
        return [
            "verify",
            "--repo",
            REPO,
            "--sha",
            self.head,
            "--ref",
            ref,
            "--source",
            self.head,
            "--recovery",
            "false",
            "--repo-path",
            str(self.repo),
            "--quality-gates",
            str(self.gates),
        ]

    def test_cli_consumes_two_page_jobs_and_passes(self):
        fake = FakeGh(
            self.root,
            [
                json.dumps(runs_page(run(ident=7, sha=self.head))),
                json.dumps(
                    [
                        {"total_count": 2, "jobs": [job("web")]},
                        {"total_count": 2, "jobs": [job("core")]},
                    ]
                ),
            ],
        )
        stdout = io.StringIO()
        with unittest.mock.patch.dict(os.environ, fake.env()):
            with contextlib.redirect_stdout(stdout):
                self.assertEqual(0, cli(self.arguments()))
        self.assertEqual(2, fake.invocation_count())
        self.assertIn("passed every required ci check", stdout.getvalue())

    def test_cli_returns_1_for_a_failing_check(self):
        fake = FakeGh(
            self.root,
            [
                json.dumps(runs_page(run(ident=7, sha=self.head))),
                json.dumps(
                    jobs_page(
                        job("web", status="in_progress", conclusion=None),
                        job("core"),
                    )
                ),
            ],
        )
        stderr = io.StringIO()
        with unittest.mock.patch.dict(os.environ, fake.env()):
            with contextlib.redirect_stderr(stderr):
                self.assertEqual(1, cli(self.arguments()))
        self.assertIn("CI check web: in_progress", stderr.getvalue())

    def test_cli_returns_2_when_gh_fails(self):
        fake = FakeGh(self.root, [], exit_code=2, stderr="rate limited")
        stderr = io.StringIO()
        with unittest.mock.patch.dict(os.environ, fake.env()):
            with contextlib.redirect_stderr(stderr):
                self.assertEqual(2, cli(self.arguments()))
        self.assertIn("release gate:", stderr.getvalue())
        self.assertIn("rate limited", stderr.getvalue())

    def test_cli_short_circuits_source_failure_before_gh(self):
        stderr = io.StringIO()
        with unittest.mock.patch.object(
            GhCli, "get", side_effect=AssertionError("API must not be called")
        ):
            with contextlib.redirect_stderr(stderr):
                self.assertEqual(1, cli(self.arguments(ref="refs/heads/topic")))
        self.assertIn("release ref must be refs/heads/main", stderr.getvalue())


class ReleaseWorkflowContractTest(unittest.TestCase):
    def test_release_workflow_delegates_the_gate(self):
        source = RELEASE_WORKFLOW.read_text(encoding="utf-8")
        match = re.search(
            r"^      - name: Verify source and CI\n(.*?)(?=^      - |\Z)",
            source,
            re.MULTILINE | re.DOTALL,
        )
        self.assertIsNotNone(match)
        step = match.group(0) if match else ""
        self.assertIn("ops/release/ci_gate.py verify", step)
        self.assertNotIn("check-runs", step)

    def test_resolve_job_can_read_actions_runs(self):
        source = RELEASE_WORKFLOW.read_text(encoding="utf-8")
        match = re.search(r"^  resolve:$", source, re.MULTILINE)
        self.assertIsNotNone(match)
        start = match.end()
        following = re.search(r"^  [a-z][a-z0-9-]*:$", source[start:], re.MULTILINE)
        block = (
            source[start:]
            if following is None
            else source[start:start + following.start()]
        )
        self.assertIn("actions: read", block)


if __name__ == "__main__":
    unittest.main()
