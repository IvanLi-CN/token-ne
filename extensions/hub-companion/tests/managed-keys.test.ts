import { describe, expect, it } from "vitest";
import { buildManagedKeyRows, keyActionState, type ManagedKeyRow } from "../src/core/managed-keys";
import type { HubKey, TokenNeUpstream } from "../src/core/schemas";

function hubKey(id: string, name: string, status = "enabled"): HubKey {
  return {
    id,
    name,
    projectId: "p1",
    status,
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

  it("hides archived keys without an upstream but keeps associated archived keys", () => {
    const rows = buildManagedKeyRows(
      [
        hubKey("k1", "token-ne/archived-abcd", "archived"),
        hubKey("k2", "token-ne/associated-abcd", "archived"),
      ],
      [upstream("u1", "Existing [HUB k2]", "k2")],
    );
    expect(rows.map((row) => row.hubKey?.id)).toEqual(["k2"]);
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

describe("Managed Keys actions", () => {
  const row = (key: HubKey | null, imported = false, linked = false): ManagedKeyRow => ({
    hubKey: key,
    upstream: imported
      ? {
          ...upstream("u1", "Imported [HUB key]", key?.id ?? "k"),
          source: { type: "hub_companion", hub_key_id: key?.id ?? "k", imported: true },
        }
      : linked
        ? upstream("u1", "Linked", key?.id ?? "k")
        : null,
    prefixManaged: key?.name.startsWith("token-ne/") ?? false,
    orphan: !imported && !linked,
  });

  it("offers both actions for a live key", () => {
    expect(keyActionState(row(hubKey("k1", "token-ne/one")))).toEqual({
      canDisable: true,
      canArchive: true,
      canArchiveUpstream: false,
      archiveBlocked: null,
    });
  });

  it("keeps archive available for a disabled key", () => {
    // Disabled keys can still be archived; only disabling is spent.
    expect(keyActionState(row(hubKey("k1", "token-ne/one", "disabled")))).toEqual({
      canDisable: false,
      canArchive: true,
      canArchiveUpstream: false,
      archiveBlocked: null,
    });
  });

  it("blocks both key actions once the key is archived", () => {
    // Re-archiving is a no-op at best; disabling would overwrite `archived`.
    expect(keyActionState(row(hubKey("k1", "token-ne/one", "Archived")))).toEqual({
      canDisable: false,
      canArchive: false,
      canArchiveUpstream: false,
      archiveBlocked: "archived",
    });
  });

  it("still offers to archive the live upstream of an archived key", () => {
    // The cascade only runs when this panel archives the key. A key archived in
    // HUB leaves its upstream routing to a dead credential, and that upstream is
    // the only thing left to act on.
    expect(keyActionState(row(hubKey("k1", "token-ne/one", "archived"), false, true))).toEqual({
      canDisable: false,
      canArchive: false,
      canArchiveUpstream: true,
      archiveBlocked: "archived",
    });
  });

  it("blocks archive for an imported key but keeps disable", () => {
    expect(keyActionState(row(hubKey("k1", "existing"), true))).toEqual({
      canDisable: true,
      canArchive: false,
      canArchiveUpstream: false,
      archiveBlocked: "imported",
    });
  });

  it("blocks both key actions when the key is missing from the HUB list", () => {
    expect(keyActionState(row(null))).toEqual({
      canDisable: false,
      canArchive: false,
      canArchiveUpstream: false,
      archiveBlocked: "missing",
    });
  });

  it("offers the upstream archive when the key is missing but its upstream is live", () => {
    // Nothing proves the key still exists, so the only reconciling action left is
    // archiving the upstream that points at it.
    expect(keyActionState(row(null, false, true))).toEqual({
      canDisable: false,
      canArchive: false,
      canArchiveUpstream: true,
      archiveBlocked: "missing",
    });
  });

  it("reports archived ahead of imported for an archived imported key", () => {
    expect(keyActionState(row(hubKey("k1", "existing", "archived"), true)).archiveBlocked).toBe(
      "archived",
    );
  });
});
