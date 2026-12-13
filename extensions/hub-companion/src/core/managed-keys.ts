import { KEY_NAME_PREFIX } from "../userscript/metadata";
import type { HubKey } from "./schemas";
import type { TokenNeUpstream } from "./schemas";

/**
 * Managed Keys = `token-ne/` prefixed HUB LLM Keys plus imported keys that an
 * upstream's `source.hub_key_id` points at. Association is by Key ID only; names
 * are never trusted. Upstreams whose Key is missing from the current HUB page are
 * still shown so the user can see the dangling source metadata.
 */
export interface ManagedKeyRow {
  hubKey: HubKey | null;
  upstream: TokenNeUpstream | null;
  prefixManaged: boolean;
  orphan: boolean;
}

export function buildManagedKeyRows(keys: HubKey[], upstreams: TokenNeUpstream[]): ManagedKeyRow[] {
  const upstreamByKeyId = new Map<string, TokenNeUpstream>();
  for (const upstream of upstreams) {
    const keyId = upstream.source?.hub_key_id;
    if (keyId) upstreamByKeyId.set(keyId, upstream);
  }
  const knownKeyIds = new Set(keys.map((key) => key.id));
  const rows: ManagedKeyRow[] = [];
  for (const key of keys) {
    const upstream = upstreamByKeyId.get(key.id) ?? null;
    const prefixManaged = key.name.startsWith(KEY_NAME_PREFIX);
    const archived = key.status?.toLowerCase() === "archived";
    // An archived key with no upstream is only history; keep associated
    // archived keys visible so a dangling source is not hidden.
    if (archived && !upstream) continue;
    if (!prefixManaged && !upstream) continue;
    rows.push({ hubKey: key, upstream, prefixManaged, orphan: upstream === null });
  }
  for (const upstream of upstreams) {
    const keyId = upstream.source?.hub_key_id;
    if (keyId && !knownKeyIds.has(keyId)) {
      rows.push({ hubKey: null, upstream, prefixManaged: false, orphan: false });
    }
  }
  return rows;
}

/** Why the Managed Keys row cannot offer an archive action. */
export type ArchiveBlockReason = "missing" | "archived" | "imported";

export interface KeyActionState {
  canDisable: boolean;
  canArchive: boolean;
  /** Non-null when `canArchive` is false; the view renders this reason instead of a button. */
  archiveBlocked: ArchiveBlockReason | null;
}

/**
 * Action availability for one Managed Keys row.
 *
 * Archived is terminal for this panel: HUB has no delete, so offering 归档 again
 * re-sends an archive for a key that already left the active set, and 禁用 would
 * overwrite `archived` with `disabled`. Imported keys are excluded by spec
 * (REQ-HUB-011: `导入 Key MUST NOT 归档`).
 */
export function keyActionState(row: ManagedKeyRow): KeyActionState {
  const key = row.hubKey;
  if (!key) return { canDisable: false, canArchive: false, archiveBlocked: "missing" };
  const status = key.status?.toLowerCase() ?? null;
  if (status === "archived") {
    return { canDisable: false, canArchive: false, archiveBlocked: "archived" };
  }
  if (row.upstream?.source?.imported === true) {
    return { canDisable: true, canArchive: false, archiveBlocked: "imported" };
  }
  return { canDisable: status !== "disabled", canArchive: true, archiveBlocked: null };
}
