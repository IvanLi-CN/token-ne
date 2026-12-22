import { useRef } from "react";
import { useLive } from "./context";
import type { ActiveRecord } from "./contract";
import { phaseMeta } from "./format";

export interface UnknownTracker {
  now: number;
  since: ReadonlyMap<string, number>;
}

/**
 * Tracks when each active request first carried hub `unknown:true` so the UI
 * can show "等待终态" for the first second and "状态未知" afterwards.
 */
export function useUnknownSince(
  records: readonly ActiveRecord[],
  fallbackRecords: readonly ActiveRecord[] = [],
): UnknownTracker {
  const state = useLive();
  const observedAt = Date.now();
  const ref = useRef<Map<string, number>>(new Map());
  const map = ref.current;
  const present = new Set<string>();
  for (const record of records) {
    present.add(record.request_id);
    if (record.unknown) {
      if (!map.has(record.request_id)) map.set(record.request_id, observedAt);
    } else {
      map.delete(record.request_id);
    }
  }
  for (const record of fallbackRecords) {
    if (present.has(record.request_id)) continue;
    present.add(record.request_id);
    if (record.unknown) {
      if (!map.has(record.request_id)) map.set(record.request_id, observedAt);
    } else {
      map.delete(record.request_id);
    }
  }
  for (const id of [...map.keys()]) {
    if (!present.has(id)) map.delete(id);
  }
  return { now: Math.max(state.now, observedAt), since: ref.current };
}

export function inflightStatus(
  record: ActiveRecord,
  tracker: UnknownTracker,
): { label: string; waiting: boolean } {
  const phase = phaseMeta[record.phase ?? ""]?.label ?? "未知";
  if (!record.unknown) return { label: phase, waiting: false };
  const since = tracker.since.get(record.request_id);
  if (since !== undefined && tracker.now - since < 1_000) {
    return { label: `${phase} · 等待终态`, waiting: true };
  }
  return { label: "状态未知", waiting: false };
}
