import { describe, expect, it } from "vitest";
import type { Deployment, Instance } from "./api";
import { coreStatusForVersion } from "./status";

const versionById = new Map([
  ["v-old", "1.2.0"],
  ["v-new", "1.3.0"],
]);

const instance = (version: string, weight: number, state = "running"): Instance => ({
  id: `${version}-${state}-${weight}`,
  version,
  container_name: `core-${version}`,
  weight,
  state,
  inflight: 0,
});

const deployment = (state: string, to = "1.3.0", from: string | null = "v-old"): Deployment => ({
  id: `dep-${state}`,
  from_version: from,
  to_version: to,
  state,
  target_weights: {},
  updated_at: "2026-12-03T00:00:00Z",
});

describe("composite core status", () => {
  it("shows completed target serving and old stopped version", () => {
    expect(
      coreStatusForVersion(
        "1.3.0",
        [instance("1.3.0", 100)],
        [deployment("completed")],
        versionById,
      ),
    ).toBe("serving");
    expect(
      coreStatusForVersion(
        "1.2.0",
        [instance("1.2.0", 0, "stopped")],
        [deployment("completed")],
        versionById,
      ),
    ).toBe("stopped");
  });

  it("shows both sides of a shifting deployment as upgrading", () => {
    expect(
      coreStatusForVersion("1.3.0", [instance("1.3.0", 50)], [deployment("shifting")], versionById),
    ).toBe("shifting");
    expect(
      coreStatusForVersion("1.2.0", [instance("1.2.0", 50)], [deployment("shifting")], versionById),
    ).toBe("shifting");
  });

  it("maps warming, ready, draining and failure without a second chip", () => {
    expect(
      coreStatusForVersion(
        "1.3.0",
        [instance("1.3.0", 0, "pending")],
        [deployment("warming")],
        versionById,
      ),
    ).toBe("warming");
    expect(
      coreStatusForVersion(
        "1.3.0",
        [instance("1.3.0", 0, "pending")],
        [deployment("ready")],
        versionById,
      ),
    ).toBe("ready");
    expect(
      coreStatusForVersion(
        "1.2.0",
        [instance("1.2.0", 0, "draining")],
        [deployment("draining_old")],
        versionById,
      ),
    ).toBe("draining");
    expect(
      coreStatusForVersion(
        "1.3.0",
        [instance("1.3.0", 0, "failed")],
        [deployment("failed")],
        versionById,
      ),
    ).toBe("failed");
  });

  it("distinguishes unused, stopped and history", () => {
    expect(coreStatusForVersion("1.3.0", [], [], versionById)).toBe("unused");
    expect(coreStatusForVersion("1.3.0", [instance("1.3.0", 0, "stopped")], [], versionById)).toBe(
      "stopped",
    );
    expect(coreStatusForVersion("1.2.0", [instance("1.2.0", 0, "running")], [], versionById)).toBe(
      "historical",
    );
  });
});
