#!/usr/bin/env python3
"""Fail when a tracked source file exceeds the per-file line budget.

The budget keeps a file reviewable in one sitting. It applies to tracked
source files only, so generated bundles and ignored build output never count.
"""
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LIMIT = 1000
EXTENSIONS = {".cjs", ".css", ".go", ".js", ".mjs", ".py", ".rs", ".sh", ".ts", ".tsx"}


def line_count(path):
    data = path.read_bytes()
    return data.count(b"\n") + (1 if data and not data.endswith(b"\n") else 0)


def tracked_sources():
    names = subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT).decode().split("\0")
    for name in names:
        if not name:
            continue
        path = ROOT / name
        if path.suffix in EXTENSIONS and path.is_file():
            yield name, line_count(path)


def check():
    counts = dict(tracked_sources())
    errors = [f"{name}: {count} lines exceeds {LIMIT}" for name, count in counts.items() if count > LIMIT]
    if errors:
        for error in errors:
            print(f"FAIL: {error}", file=sys.stderr)
        return 1
    print(f"PASS: {len(counts)} tracked source files fit the {LIMIT}-line budget")
    return 0


if __name__ == "__main__":
    sys.exit(check())
