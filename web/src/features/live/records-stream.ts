import type { RecordFilterState } from "../records/filters";
import type { ActiveRecord, LiveRecord } from "./contract";

/** The in-flight set is a live gauge, not a paginated history. */
export const INFLIGHT_DISPLAY_LIMIT = 100;

export type StreamRow =
  | {
      kind: "inflight";
      key: string;
      identity: string;
      record: ActiveRecord;
    }
  | {
      kind: "terminal";
      key: string;
      identity: string;
      record: LiveRecord;
    };

export interface MergeStreamOptions {
  /**
   * Hides every in-flight row and its counters. The records page derives this
   * from a status filter; the old independent switch is gone.
   */
  terminalOnly: boolean;
  inflightLimit?: number;
  /** Hub-reported active records omitted from the snapshot. */
  overflow?: number;
}

export interface MergedStream {
  rows: StreamRow[];
  inflightShown: number;
  /** Active rows matching the filters (including unknown-grace rows), plus hub overflow. */
  inflightTotal: number;
  /** Rows hidden by the 100-row display cap, plus hub overflow. */
  inflightHidden: number;
  terminalCount: number;
}

export function activeStartedAtMs(record: ActiveRecord): number {
  if (!record.started_at) return 0;
  const at = Date.parse(record.started_at);
  return Number.isNaN(at) ? 0 : at;
}

/**
 * The gateway receive time of a terminal row. The usage event only carries the
 * assembly time (`occurred_at`); the measured request duration gives the start.
 * A missing or zero duration falls back to the assembly time.
 */
export function recordReceivedAtMs(record: LiveRecord): number {
  const at = Date.parse(record.occurred_at);
  if (Number.isNaN(at)) return 0;
  const duration = record.duration_ms;
  return typeof duration === "number" && Number.isFinite(duration) && duration > 0
    ? at - duration
    : at;
}

/** The receive time of a terminal record as an ISO string, for display. */
export function recordReceivedAtIso(record: LiveRecord): string {
  const at = recordReceivedAtMs(record);
  return at === 0 ? record.occurred_at : new Date(at).toISOString();
}

function activeMatches(record: ActiveRecord, filters: RecordFilterState): boolean {
  if (filters.model.length > 0 && !filters.model.includes(record.requested_model ?? "")) {
    return false;
  }
  if (filters.resolved_model && record.resolved_model !== filters.resolved_model) return false;
  if (filters.upstream.length > 0 && !filters.upstream.includes(record.upstream_id ?? "")) {
    return false;
  }
  if (
    filters.downstream_key.length > 0 &&
    !filters.downstream_key.includes(record.downstream_key_id ?? "")
  ) {
    return false;
  }
  // An in-flight row is always a gateway event; a source filter for imported
  // history cannot match it.
  if (filters.source && filters.source !== "gateway") return false;
  // Outcome and HTTP status only describe terminal rows. The caller forces
  // terminal-only mode when either filter is set, so no active row can match.
  if (filters.outcome.length > 0 || filters.http_status.length > 0) return false;
  return true;
}

export function activeRow(record: ActiveRecord): StreamRow {
  return {
    kind: "inflight",
    key: `inflight:${record.request_id}`,
    identity: record.request_id,
    record,
  };
}

export function terminalRow(record: LiveRecord): StreamRow {
  return {
    kind: "terminal",
    key: `terminal:${record.event_id}`,
    identity: record.request_id || record.event_id,
    record,
  };
}

function streamReceivedAt(row: StreamRow): number {
  return row.kind === "inflight" ? activeStartedAtMs(row.record) : recordReceivedAtMs(row.record);
}

/**
 * Merge the active snapshot with the terminal records. The records topic is
 * already filtered and capped by the server; only active rows are filtered
 * here. Rows are ordered by the gateway receive time: active rows carry
 * `started_at`; terminal usage records only carry the assembly time, so their
 * receive time is derived from `occurred_at - duration_ms`. A terminal row
 * always wins over an active row with the same request id.
 */
export function mergeStreamRows(
  active: readonly ActiveRecord[],
  terminal: readonly LiveRecord[],
  filters: RecordFilterState,
  options: MergeStreamOptions,
): MergedStream {
  const terminalIdentities = new Set(
    terminal.map((record) => record.request_id || record.event_id),
  );
  const activeLimit = options.inflightLimit ?? INFLIGHT_DISPLAY_LIMIT;
  const filteredActive = options.terminalOnly
    ? []
    : active
        .filter((record) => activeMatches(record, filters))
        .sort((left, right) => {
          const byTime = activeStartedAtMs(right) - activeStartedAtMs(left);
          return byTime !== 0 ? byTime : left.request_id.localeCompare(right.request_id);
        })
        .filter((record) => !terminalIdentities.has(record.request_id));
  const shownActive = filteredActive.slice(0, activeLimit);
  const overflow = options.overflow ?? 0;
  const rows = [...shownActive.map(activeRow), ...terminal.map(terminalRow)].sort((left, right) => {
    const byTime = streamReceivedAt(right) - streamReceivedAt(left);
    return byTime !== 0 ? byTime : left.identity.localeCompare(right.identity);
  });
  return {
    rows,
    inflightShown: shownActive.length,
    inflightTotal: options.terminalOnly ? 0 : filteredActive.length + overflow,
    inflightHidden: options.terminalOnly
      ? 0
      : Math.max(0, filteredActive.length - activeLimit) + overflow,
    terminalCount: terminal.length,
  };
}

export interface FrozenStream {
  order: string[];
  identities: Set<string>;
  rows: Map<string, StreamRow>;
}

export function freezeStream(rows: readonly StreamRow[]): FrozenStream {
  return {
    order: rows.map((row) => row.key),
    identities: new Set(rows.map((row) => row.identity)),
    rows: new Map(rows.map((row) => [row.key, row])),
  };
}

export interface PausedStream {
  rows: StreamRow[];
  newCount: number;
}

export interface FrozenUpdateOptions {
  /** Hide frozen in-flight rows because the current view is terminal-only. */
  dropInflight?: boolean;
  /** Request ids present in the unfiltered live.active payload. */
  liveActiveIds?: ReadonlySet<string>;
  /** All request identities in the unfiltered active+terminal payloads. */
  allIdentities?: Iterable<string>;
}

/**
 * Pause freezes the row set, not the row content: an existing in-flight row
 * keeps updating and becomes a terminal row in place when its record arrives.
 * A row that vanished without a terminal record stays as "unknown" until the
 * user resumes. Rows that appeared after the pause are counted by identity and
 * not shown.
 */
export function updateFrozenStream(
  frozen: FrozenStream,
  current: readonly StreamRow[],
  options: FrozenUpdateOptions = {},
): PausedStream {
  const byKey = new Map<string, StreamRow>();
  const byIdentity = new Map<string, StreamRow[]>();
  for (const row of current) {
    byKey.set(row.key, row);
    const group = byIdentity.get(row.identity);
    if (group) group.push(row);
    else byIdentity.set(row.identity, [row]);
  }
  const rows: StreamRow[] = [];
  const consumedKeys = new Set<string>();
  for (const key of frozen.order) {
    const previous = frozen.rows.get(key);
    if (!previous) continue;
    let next = byKey.get(key);
    if (!next) {
      const candidates = byIdentity.get(previous.identity) ?? [];
      next =
        previous.kind === "inflight"
          ? candidates.find((candidate) => !consumedKeys.has(candidate.key))
          : candidates.find(
              (candidate) =>
                candidate.kind === "terminal" &&
                candidate.record.event_id === previous.record.event_id,
            );
    }
    if (next) {
      consumedKeys.add(next.key);
      const promoted = { ...next, key: previous.key };
      rows.push(promoted);
      // Persist the promoted row: a later tick may no longer carry the
      // terminal record, and the frozen row must keep the terminal result.
      frozen.rows.set(key, promoted);
      continue;
    }
    if (previous.kind === "inflight") {
      if (options.dropInflight) continue;
      if (options.liveActiveIds?.has(previous.identity)) continue;
      rows.push({
        ...previous,
        record: { ...previous.record, unknown: true },
      });
    } else {
      rows.push(previous);
    }
  }
  const newIdentities = new Set<string>();
  const identities = options.allIdentities ?? current.map((row) => row.identity);
  for (const identity of identities) {
    if (!frozen.identities.has(identity)) newIdentities.add(identity);
  }
  return { rows, newCount: newIdentities.size };
}

export function activeElapsedMs(record: ActiveRecord, now: number): number | null {
  if (!record.started_at) return null;
  const started = Date.parse(record.started_at);
  if (Number.isNaN(started)) return null;
  return Math.max(0, now - started);
}
