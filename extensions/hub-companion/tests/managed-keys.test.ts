import { describe, expect, it } from "vitest";
import { buildManagedKeyRows } from "../src/core/managed-keys";
import type { HubKey, TokenNeUpstream } from "../src/core/schemas";

function hubKey(id: string, name: string): HubKey {
  return {
    id,
    name,
    projectId: "p1",
    status: "enabled",
    createdAt: null,
    profile: { activeProfile: null, profiles: [] },
  };
}

function upstream(id: string, name: string, hubKeyId: string | null): TokenNeUpstream {
  return {
    id,
    name,
    base_url: "https://hub.linux.do",
    auth_style: "bearer",
    enabled: true,
    source: hubKeyId ? { type: "hub_companion", hub_key_id: hubKeyId } : null,
  };
}

describe("Managed Keys association", () => {
  it("includes token-ne/ keys and imported keys referenced by an upstream source", () => {
    const rows = buildManagedKeyRows(
      [hubKey("k1", "token-ne/one-abcd"), hubKey("k2", "existing-key"), hubKey("k3", "unrelated")],
      [upstream("u1", "Existing [HUB k2]", "k2")],
    );
    expect(rows.map((row) => row.hubKey?.id)).toEqual(["k1", "k2"]);
    expect(rows[0]).toMatchObject({ prefixManaged: true, orphan: true });
    expect(rows[1]).toMatchObject({ prefixManaged: false, orphan: false });
  });

  it("associates by Key ID only, never by name", () => {
    const rows = buildManagedKeyRows(
      [hubKey("k1", "token-ne/one-abcd")],
      [upstream("u1", "token-ne/one-abcd [HUB k2]", "k2")],
    );
    const prefixed = rows.find((row) => row.hubKey?.id === "k1");
    expect(prefixed?.orphan).toBe(true);
    const synthetic = rows.find((row) => row.hubKey === null);
    expect(synthetic?.upstream?.id).toBe("u1");
  });

  it("shows upstreams whose Key is missing from the current HUB page", () => {
    const rows = buildManagedKeyRows([], [upstream("u1", "Missing [HUB k9]", "k9")]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ hubKey: null, orphan: false });
  });

  it("ignores upstreams without a hub_key_id", () => {
    const rows = buildManagedKeyRows([], [upstream("u1", "Manual", null)]);
    expect(rows).toHaveLength(0);
  });
});
