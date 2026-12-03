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
# Files that predate the budget. The number is the ceiling they had when the
# gate was added: they may shrink, never grow. Delete the entry once the file
# fits LIMIT so the general rule applies again.
LEGACY = {
    "core/src/affinity.rs": 1409,
    "core/src/config.rs": 1071,
    "core/src/proxy/commit.rs": 1969,
    "core/src/proxy/conversion.rs": 1928,
    "server/internal/cores/control_test.go": 1324,
    "server/internal/cores/egress_snapshot_test.go": 1007,
    "server/internal/cores/runtime.go": 1199,
    "server/internal/cores/snapshot.go": 1065,
    "server/internal/live/payloads.go": 1300,
    "web/src/demo/mock/state.ts": 2267,
    "web/src/demo/mock/transport.ts": 1284,
    "web/src/features/live/panels-overview.tsx": 1116,
    "web/src/features/live/panels-performance.tsx": 1178,
    "web/src/features/models/management.test.tsx": 1331,
    "web/src/features/upstreams/page.tsx": 1333,
    "web/src/index.css": 3468,
}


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
    errors = []
    counts = dict(tracked_sources())
    for name, count in counts.items():
        ceiling = LEGACY.get(name, LIMIT)
        if count > ceiling:
            errors.append(f"{name}: {count} lines exceeds {ceiling}")
    for name, ceiling in LEGACY.items():
        if name not in counts:
            errors.append(f"{name}: legacy entry does not name a tracked source file; remove it")
        elif counts[name] <= LIMIT:
            errors.append(f"{name}: {counts[name]} lines now fits the {LIMIT}-line budget; remove the legacy entry")

    if errors:
        for error in errors:
            print(f"FAIL: {error}", file=sys.stderr)
        return 1
    print(f"PASS: {len(counts)} tracked source files fit the {LIMIT}-line budget ({len(LEGACY)} legacy exemptions)")
    return 0


if __name__ == "__main__":
    sys.exit(check())
