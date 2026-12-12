#!/usr/bin/env python3
"""Build an optional SemVer compatibility record for an explicit scope.

This tool implements the `semver-change-governance` policy shape: it records
planned, current and verified impact for `public-api` and `persistent-state`
separately, and it never selects a release target, tag or version.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

SUPPORTED_CONTRACTS = ("public-api", "persistent-state")
IMPACTS = ("patch", "minor", "major")

PUBLIC_API_PATTERNS = (
    "openapi.yaml",
    "docs/api.md",
    "server/internal/httpapi/",
    "web/src/api/",
    "extensions/",
)
PERSISTENT_STATE_PATTERNS = (
    "ops/migrations/",
    "server/internal/store/",
    "server/internal/pricesource/datasets/",
    "ops/compose.yaml",
)


class ImpactError(ValueError):
    pass


def git(repo: Path, *args: str) -> str:
    result = subprocess.run(
        ["git", "-C", str(repo), *args], check=False, text=True, capture_output=True
    )
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip()
        raise ImpactError(f"git {' '.join(args)} failed: {detail}")
    return result.stdout


def changed_paths(repo: Path, base: str, head: str) -> list[str]:
    output = git(repo, "diff", "--name-only", base, head)
    return sorted({line.strip() for line in output.splitlines() if line.strip()})


def touched(paths: list[str], patterns: tuple[str, ...]) -> list[str]:
    return [path for path in paths if path.startswith(patterns)]


def highest(impacts: list[str]) -> str:
    order = {impact: index for index, impact in enumerate(IMPACTS)}
    return max(impacts, key=order.__getitem__)


def classify_public_api(planned: str, evidence: list[str]) -> dict[str, object]:
    if not evidence:
        return {
            "change": "none",
            "impact": "patch",
            "reasoning": "no public-API surface changed in this scope",
            "evidence": [],
        }
    return {
        "change": "compatible" if planned != "major" else "breaking",
        "impact": planned,
        "reasoning": f"public-API surface changed; owner declared {planned}",
        "evidence": evidence,
    }


def classify_persistent_state(
    planned: str, applicable: bool, evidence: list[str], supported_range: str
) -> dict[str, object]:
    if not applicable:
        return {
            "applicable": False,
            "impact": "patch",
            "reasoning": "no durable state contract is in scope",
            "source_program_compatibility_range": supported_range,
            "evidence": [],
        }
    if not evidence:
        raise ImpactError(
            "persistent-state is in scope but no state surface changed; "
            "pass state_applicable=false or widen the base/head range"
        )
    return {
        "applicable": True,
        "impact": planned,
        "reasoning": f"durable state surface changed; owner declared {planned}",
        "source_program_compatibility_range": supported_range,
        "evidence": evidence,
    }


def build_record(argv: list[str]) -> dict[str, object]:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", default=".")
    parser.add_argument("--base", required=True)
    parser.add_argument("--head", required=True)
    parser.add_argument("--contracts", required=True)
    parser.add_argument("--impact", required=True)
    parser.add_argument("--reasoning", required=True)
    parser.add_argument("--state-applicable", default="false")
    parser.add_argument("--supported-range", default="all released versions of this Major")
    parser.add_argument("--description", default="")
    parser.add_argument("--now", default=None)
    args = parser.parse_args(argv)

    repo = Path(args.repo).resolve()
    contracts = [item.strip() for item in args.contracts.split(",") if item.strip()]
    if not contracts:
        raise ImpactError("at least one contract is required")
    for contract in contracts:
        if contract not in SUPPORTED_CONTRACTS:
            raise ImpactError(f"unsupported contract: {contract}")
    if args.impact not in IMPACTS:
        raise ImpactError(f"unsupported impact: {args.impact}")
    applicable = args.state_applicable == "true"

    base = git(repo, "rev-parse", "--verify", f"{args.base}^{{commit}}").strip()
    head = git(repo, "rev-parse", "--verify", f"{args.head}^{{commit}}").strip()
    if base == head:
        raise ImpactError("base and head resolve to the same commit")

    paths = changed_paths(repo, base, head)
    api_evidence = touched(paths, PUBLIC_API_PATTERNS)
    state_evidence = touched(paths, PERSISTENT_STATE_PATTERNS)

    public_api = classify_public_api(args.impact, api_evidence)
    persistent = classify_persistent_state(
        args.impact, applicable, state_evidence, args.supported_range
    )

    impacts: list[str] = []
    if "public-api" in contracts:
        impacts.append(str(public_api["impact"]))
    if "persistent-state" in contracts:
        impacts.append(str(persistent["impact"]))
    maximum = highest(impacts)

    timestamp = args.now or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "schema_version": 1,
        "kind": "version-impact-record",
        "usage": {
            "scope": "optional-compatibility-governance",
            "required_for_manual_release": False,
            "per_pr_release_evidence": False,
            "target_selection": "out-of-scope",
        },
        "change": {
            "description": args.description or f"{base[:12]}..{head[:12]}",
            "release_unit_description": f"commits {base[:12]}..{head[:12]}",
            "affected_contracts": contracts,
        },
        "classification": {
            "allowed_impacts": list(IMPACTS),
            "planned": {
                "impact": args.impact,
                "reasoning": args.reasoning,
                "assessed_at": timestamp,
                "evidence": [],
            },
            "current": {
                "impact": maximum,
                "scope_drift": {
                    "detected": maximum != args.impact,
                    "description": (
                        f"evidence implies {maximum}, owner declared {args.impact}"
                        if maximum != args.impact
                        else "none"
                    ),
                },
                "reasoning": "derived from the changed paths under each declared contract",
                "reassessed_at": timestamp,
                "evidence": api_evidence + state_evidence,
            },
            "verified": {
                "impact": maximum,
                "reasoning": "same evidence as current; verification is the CI run of this record",
                "verified_at": timestamp,
                "evidence": api_evidence + state_evidence,
            },
        },
        "compatibility_evidence": {
            "public_api": public_api,
            "persistent_state": persistent,
        },
        "release_unit": {
            "member_change_records": [f"{base[:12]}..{head[:12]}"],
            "maximum_verified_impact": maximum,
            "calculation_evidence": impacts,
        },
        "refs": {"base_sha": base, "head_sha": head, "changed_paths": paths},
    }


def main(argv: list[str]) -> int:
    try:
        record = build_record(argv)
    except ImpactError as error:
        print(f"version impact: {error}", file=sys.stderr)
        return 2
    print(json.dumps(record, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
