#!/usr/bin/env python3
"""Gate a release on the `ci` workflow run for its source commit.

`release.yml` defines jobs with the same names as `ci.yml` (`core`, `web`, ...).
Reading `commits/{sha}/check-runs` by name let a failed release's own skipped
jobs shadow the successful `ci` jobs: every later dispatch read the newer
`completed:skipped` record and failed, locking the pipeline.

This gate never reads check-runs. It resolves the latest `ci` workflow run for
the source SHA, reads that run's jobs, and compares them with the
`required_checks` declared in `.github/quality-gates.json`. Check-runs produced
by any other workflow can neither satisfy nor poison it.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path
from typing import Protocol
from urllib.parse import quote

CI_WORKFLOW = "ci.yml"
REQUIRED_REF = "refs/heads/main"
PER_PAGE = 100


class GateError(RuntimeError):
    """The gate could not reach a verdict (configuration or API failure)."""


class Api(Protocol):
    def get(self, path: str) -> object: ...


def workflow_runs_path(repo: str, sha: str) -> str:
    return (
        f"repos/{repo}/actions/workflows/{CI_WORKFLOW}/runs"
        f"?head_sha={quote(sha)}&per_page={PER_PAGE}"
    )


def run_jobs_path(repo: str, run_id: int) -> str:
    return f"repos/{repo}/actions/runs/{run_id}/jobs?per_page={PER_PAGE}"


def load_required_checks(path: Path) -> list[str]:
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise GateError(f"quality gates: cannot read {path}: {error}") from error
    if not isinstance(document, dict):
        raise GateError(f"quality gates: {path} must contain a JSON object")
    checks = document.get("required_checks")
    if not isinstance(checks, list) or not checks:
        raise GateError(f"quality gates: {path} declares no required_checks")
    if not all(isinstance(check, str) and check for check in checks):
        raise GateError(f"quality gates: {path} required_checks must be non-empty strings")
    if len(set(checks)) != len(checks):
        raise GateError(f"quality gates: {path} repeats a required check")
    return checks


class GhCli:
    """GitHub REST client backed by the `gh` CLI available in Actions runners."""

    def get(self, path: str) -> object:
        command = ["gh", "api", "--paginate", "--slurp", path]
        result = subprocess.run(command, text=True, capture_output=True, check=False)
        if result.returncode != 0:
            detail = (result.stderr or result.stdout).strip()
            raise GateError(f"gh api {path} failed: {detail}")
        try:
            return json.loads(result.stdout)
        except json.JSONDecodeError as error:
            raise GateError(f"gh api {path} returned invalid JSON: {error}") from error


def page_items(payload: object, key: str) -> list[dict[str, object]]:
    pages = payload if isinstance(payload, list) else [payload]
    items: list[dict[str, object]] = []
    for page in pages:
        if isinstance(page, dict):
            values = page.get(key, [])
        elif isinstance(page, list):
            values = page
        else:
            raise GateError(f"unexpected API page: {page!r}")
        if not isinstance(values, list):
            raise GateError(f"unexpected API field {key}: {values!r}")
        items.extend(values)
    return items


def _workflow_file(run: dict[str, object]) -> str:
    path = str(run.get("path") or "").split("@", 1)[0]
    return path.rsplit("/", 1)[-1]


def latest_ci_run(runs: list[dict[str, object]], sha: str) -> dict[str, object] | None:
    eligible = [
        run
        for run in runs
        if run.get("head_sha") == sha and _workflow_file(run) == CI_WORKFLOW
    ]
    if not eligible:
        return None
    return max(
        eligible,
        key=lambda run: (str(run.get("created_at") or ""), int(run.get("id") or 0)),
    )


def ci_run_jobs(
    api: Api, repo: str, sha: str
) -> tuple[dict[str, object] | None, list[dict[str, object]]]:
    runs = page_items(api.get(workflow_runs_path(repo, sha)), "workflow_runs")
    run = latest_ci_run(runs, sha)
    if run is None:
        return None, []
    run_id = run.get("id")
    if not isinstance(run_id, int):
        raise GateError(f"ci workflow run for {sha} has no id: {run!r}")
    jobs = page_items(api.get(run_jobs_path(repo, run_id)), "jobs")
    return run, jobs


def job_state(job: dict[str, object]) -> str:
    status = str(job.get("status") or "")
    conclusion = job.get("conclusion")
    return f"{status}:{conclusion}" if conclusion else status


def _job_rank(job: dict[str, object]) -> tuple[int, str, int]:
    return (
        int(job.get("run_attempt") or 0),
        str(job.get("started_at") or ""),
        int(job.get("id") or 0),
    )


def check_failures(
    required: list[str], jobs: list[dict[str, object]]
) -> list[str]:
    latest: dict[str, dict[str, object]] = {}
    for job in jobs:
        name = job.get("name")
        if not isinstance(name, str):
            continue
        current = latest.get(name)
        if current is None or _job_rank(job) >= _job_rank(current):
            latest[name] = job
    failures: list[str] = []
    for name in required:
        job = latest.get(name)
        state = "missing" if job is None else job_state(job)
        if state != "completed:success":
            failures.append(f"CI check {name}: {state}")
    return failures


def git(repo: Path, *args: str) -> str:
    result = subprocess.run(
        ["git", "-C", str(repo), *args],
        text=True,
        capture_output=True,
        check=False,
    )
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip()
        raise GateError(f"git {' '.join(args)} failed: {detail}")
    return result.stdout.strip()


def is_ancestor(repo: Path, ancestor: str, descendant: str) -> bool:
    result = subprocess.run(
        ["git", "-C", str(repo), "merge-base", "--is-ancestor", ancestor, descendant],
        text=True,
        capture_output=True,
        check=False,
    )
    if result.returncode == 0:
        return True
    if result.returncode == 1:
        return False
    detail = (result.stderr or result.stdout).strip()
    raise GateError(f"git merge-base --is-ancestor failed: {detail}")


def source_failures(
    repo: Path, ref: str, head: str, source: str, recovery: bool
) -> list[str]:
    failures: list[str] = []
    if ref != REQUIRED_REF:
        failures.append(f"release ref must be {REQUIRED_REF}, got {ref}")
    actual_head = git(repo, "rev-parse", "HEAD")
    if actual_head != head:
        failures.append(f"HEAD {actual_head} does not match release source {head}")
    if recovery:
        if not is_ancestor(repo, source, "origin/main"):
            failures.append(
                f"recovery source {source} is not an ancestor of origin/main"
            )
    else:
        origin_main = git(repo, "rev-parse", "origin/main")
        if origin_main != source:
            failures.append(
                f"origin/main {origin_main} does not match release source {source}"
            )
    return failures


def verify(
    repo: str,
    sha: str,
    ref: str,
    source: str,
    recovery: bool,
    repo_path: Path,
    quality_gates: Path,
    api: Api | None = None,
) -> list[str]:
    failures = source_failures(repo_path, ref, sha, source, recovery)
    if failures:
        return failures
    required = load_required_checks(quality_gates)
    _, jobs = ci_run_jobs(api or GhCli(), repo, sha)
    return check_failures(required, jobs)


def cli(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    verify_parser = sub.add_parser("verify")
    verify_parser.add_argument("--repo", required=True, help="owner/name")
    verify_parser.add_argument("--sha", required=True)
    verify_parser.add_argument("--ref", required=True)
    verify_parser.add_argument("--source", required=True)
    verify_parser.add_argument("--recovery", required=True, choices=["true", "false"])
    verify_parser.add_argument("--repo-path", default=".")
    verify_parser.add_argument(
        "--quality-gates", default=".github/quality-gates.json"
    )
    args = parser.parse_args(argv)
    if args.command != "verify":
        return 2
    try:
        failures = verify(
            args.repo,
            args.sha,
            args.ref,
            args.source,
            args.recovery == "true",
            Path(args.repo_path),
            Path(args.quality_gates),
        )
    except GateError as error:
        print(f"release gate: {error}", file=sys.stderr)
        return 2
    if failures:
        for failure in failures:
            print(failure, file=sys.stderr)
        return 1
    print(f"release gate: {args.sha} passed every required ci check")
    return 0


if __name__ == "__main__":
    raise SystemExit(cli(sys.argv[1:]))
