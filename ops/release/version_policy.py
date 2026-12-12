#!/usr/bin/env python3
"""Resolve target-only release versions from trusted final tags.

Two grammar paths share one release target field:

- final: `patch`, `minor`, `major` or an exact `X.Y.Z`
- pre-release: `rc` (next `-rc.N` above the highest reachable pre-release of the
  current final baseline) or an exact `X.Y.Z-rc.N`

A trusted final tag is the only numeric baseline for final releases. Pre-release
tags never advance that baseline, and `latest` is never moved by a pre-release
(see `docs/adr/0051-prerelease-channel.md`).
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

FINAL_TAG = re.compile(r"^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")
PRERELEASE_TAG = re.compile(
    r"^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-rc\.([1-9]\d*)$"
)
VERSION = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")
PRERELEASE_VERSION = re.compile(
    r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-rc\.([1-9]\d*)$"
)
SYMBOLIC = {"patch", "minor", "major"}
PRERELEASE_SYMBOLIC = "rc"


class PolicyError(ValueError):
    pass


def parse_final_tag(tag: str) -> tuple[int, int, int] | None:
    match = FINAL_TAG.fullmatch(tag)
    if not match:
        return None
    return tuple(int(part) for part in match.groups())


def parse_prerelease_tag(tag: str) -> tuple[int, int, int, int] | None:
    match = PRERELEASE_TAG.fullmatch(tag)
    if not match:
        return None
    return tuple(int(part) for part in match.groups())


def parse_version(target: str) -> tuple[int, int, int]:
    match = VERSION.fullmatch(target)
    if not match:
        raise PolicyError(f"invalid exact version: {target}")
    return tuple(int(part) for part in match.groups())


def parse_prerelease_version(target: str) -> tuple[int, int, int, int]:
    match = PRERELEASE_VERSION.fullmatch(target)
    if not match:
        raise PolicyError(f"invalid exact pre-release version: {target}")
    return tuple(int(part) for part in match.groups())


def format_version(version: tuple[int, int, int]) -> str:
    return ".".join(str(part) for part in version)


def format_prerelease_version(version: tuple[int, int, int, int]) -> str:
    return ".".join(str(part) for part in version[:3]) + f"-rc.{version[3]}"


def resolve_target(target: str, baseline: tuple[int, int, int]) -> tuple[int, int, int]:
    if target == "patch":
        return (baseline[0], baseline[1], baseline[2] + 1)
    if target == "minor":
        return (baseline[0], baseline[1] + 1, 0)
    if target == "major":
        return (baseline[0] + 1, 0, 0)
    return parse_version(target)


def prerelease_base(target: str, baseline: tuple[int, int, int]) -> tuple[int, int, int]:
    """Return the final version a pre-release is cut from.

    `rc` cuts from the *next* final version, so the pre-release trains the
    series that the next final release will publish.
    """
    if target == PRERELEASE_SYMBOLIC:
        return resolve_target("patch", baseline)
    return parse_prerelease_version(target)[:3]


def resolve_prerelease_target(
    target: str, baseline: tuple[int, int, int], reachable_prereleases: list[tuple[int, int, int, int]]
) -> tuple[int, int, int, int]:
    base = prerelease_base(target, baseline)
    if base <= baseline:
        raise PolicyError(
            f"pre-release base {format_version(base)} must be greater than the trusted baseline "
            f"{format_version(baseline)}"
        )
    if target != PRERELEASE_SYMBOLIC:
        exact = parse_prerelease_version(target)
        if exact[3] < 1:
            raise PolicyError("pre-release sequence must be >= 1")
        return exact
    sequence = 0
    for candidate in reachable_prereleases:
        if candidate[:3] == base and candidate[3] > sequence:
            sequence = candidate[3]
    return (*base, sequence + 1)


def is_prerelease_target(target: str) -> bool:
    return target == PRERELEASE_SYMBOLIC or PRERELEASE_VERSION.fullmatch(target) is not None


def _final_release(
    target: str,
    source_finals: list[tuple[int, int, int]],
    reachable_finals: list[tuple[int, int, int]],
    all_tags: list[str],
    run_attempt: int,
) -> dict[str, object]:
    if source_finals:
        if len(source_finals) != 1:
            raise PolicyError("source has multiple final release tags")
        version = source_finals[0]
        if target not in SYMBOLIC and parse_version(target) != version:
            raise PolicyError("exact target does not match the existing source tag")
        if run_attempt <= 1:
            raise PolicyError(
                "source already has a final release tag; re-run the original workflow"
            )
        baseline = max(reachable_finals, default=(0, 0, 0))
        if version < baseline:
            raise PolicyError("existing source tag is below the trusted baseline")
        return {
            "version": format_version(version),
            "tag": f"v{format_version(version)}",
            "baseline": format_version(baseline),
            "recovery": True,
            "prerelease": False,
        }

    baseline = max(reachable_finals, default=(0, 0, 0))
    version = resolve_target(target, baseline)
    if version <= baseline:
        raise PolicyError("resolved version must be greater than the trusted baseline")
    tag = f"v{format_version(version)}"
    if tag in all_tags:
        raise PolicyError(f"tag {tag} already exists on another source")
    return {
        "version": format_version(version),
        "tag": tag,
        "baseline": format_version(baseline),
        "recovery": False,
        "prerelease": False,
    }


def _prerelease_release(
    target: str,
    source_finals: list[tuple[int, int, int]],
    source_prereleases: list[tuple[int, int, int, int]],
    reachable_finals: list[tuple[int, int, int]],
    reachable_prereleases: list[tuple[int, int, int, int]],
    all_tags: list[str],
    run_attempt: int,
) -> dict[str, object]:
    if source_finals:
        raise PolicyError(
            "source already carries a final release tag; pre-releases must be cut from an "
            "unreleased source"
        )
    baseline = max(reachable_finals, default=(0, 0, 0))
    if source_prereleases:
        if len(source_prereleases) != 1:
            raise PolicyError("source has multiple pre-release tags")
        version = source_prereleases[0]
        if target != PRERELEASE_SYMBOLIC and parse_prerelease_version(target) != version:
            raise PolicyError("exact target does not match the existing source tag")
        if run_attempt <= 1:
            raise PolicyError(
                "source already has a pre-release tag; re-run the original workflow"
            )
        if version[:3] <= baseline:
            raise PolicyError("existing pre-release tag is below the trusted baseline")
        return {
            "version": format_prerelease_version(version),
            "tag": f"v{format_prerelease_version(version)}",
            "baseline": format_version(baseline),
            "recovery": True,
            "prerelease": True,
        }

    version = resolve_prerelease_target(target, baseline, reachable_prereleases)
    tag = f"v{format_prerelease_version(version)}"
    if tag in all_tags:
        raise PolicyError(f"tag {tag} already exists on another source")
    return {
        "version": format_prerelease_version(version),
        "tag": tag,
        "baseline": format_version(baseline),
        "recovery": False,
        "prerelease": True,
    }


def canonical_version(
    target: str,
    reachable_tags: list[str],
    source_tags: list[str],
    all_tags: list[str],
    run_attempt: int = 1,
) -> dict[str, object]:
    reachable_finals = sorted(
        version for tag in reachable_tags if (version := parse_final_tag(tag)) is not None
    )
    source_finals = sorted(
        version for tag in source_tags if (version := parse_final_tag(tag)) is not None
    )
    reachable_prereleases = sorted(
        version
        for tag in reachable_tags
        if (version := parse_prerelease_tag(tag)) is not None
    )
    source_prereleases = sorted(
        version for tag in source_tags if (version := parse_prerelease_tag(tag)) is not None
    )
    if source_finals and source_prereleases:
        raise PolicyError(
            "source carries both a final and a pre-release tag; pick one identity"
        )
    if is_prerelease_target(target):
        return _prerelease_release(
            target,
            source_finals,
            source_prereleases,
            reachable_finals,
            reachable_prereleases,
            all_tags,
            run_attempt,
        )
    return _final_release(target, source_finals, reachable_finals, all_tags, run_attempt)


def git(repo: Path, *args: str) -> str:
    result = subprocess.run(
        ["git", "-C", str(repo), *args],
        check=False,
        text=True,
        capture_output=True,
    )
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip()
        raise PolicyError(f"git {' '.join(args)} failed: {detail}")
    return result.stdout


def cli(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)
    resolve = sub.add_parser("resolve")
    resolve.add_argument("--target", required=True)
    resolve.add_argument("--source", default="HEAD")
    resolve.add_argument("--repo", default=".")
    resolve.add_argument("--run-attempt", type=int, default=1)
    args = parser.parse_args(argv)
    if args.command != "resolve":
        return 2
    try:
        repo = Path(args.repo).resolve()
        source = git(repo, "rev-parse", "--verify", f"{args.source}^{{commit}}").strip()
        reachable = git(repo, "tag", "--merged", source, "--list", "v*").splitlines()
        at_source = git(repo, "tag", "--points-at", source, "--list", "v*").splitlines()
        all_tags = git(repo, "tag", "--list", "v*").splitlines()
        result = canonical_version(
            args.target, reachable, at_source, all_tags, run_attempt=args.run_attempt
        )
        result["source"] = source
        print(json.dumps(result, sort_keys=True))
        return 0
    except PolicyError as error:
        print(f"version policy: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(cli(sys.argv[1:]))
