import type {
  Billing,
  Ledger,
  LedgerScopeSummary,
  PriceTimelineSegment,
  SourceMapping,
} from "../../lib/api";
import { fixturePrefix, iso, nextFixtureId } from "./fixture-kit";
import type { DemoLedgerTimeline, DemoState } from "./state-types";

/** The global scope of every ledger uses a null upstream id. */
export const GLOBAL_SCOPE = "global";

/** Timeline map key of one ledger scope. */
export function ledgerTimelineKey(ledgerId: string, upstreamId: string | null): string {
  return `${ledgerId}:${upstreamId ?? GLOBAL_SCOPE}`;
}

export function emptyScope(locked: boolean): LedgerScopeSummary {
  return {
    upstream_id: null,
    scope: "global",
    current: null,
    price_revision_id: null,
    locked,
    source_id: null,
    source_model_id: null,
    updated_at: null,
  };
}

export function emptyTimeline(
  ledgerId: string,
  upstreamId: string | null,
  id: string,
  pricingVersion: number,
): DemoLedgerTimeline {
  return {
    id,
    ledger_id: ledgerId,
    model_id: "",
    upstream_id: upstreamId,
    scope: upstreamId ? "upstream" : "global",
    version: 1,
    pricing_version: pricingVersion,
    segments: [],
    current: null,
    next_change: null,
    pricing_gap: true,
  };
}

/** Strip a timeline segment down to its billing dimensions. */
export function billingOf(segment: PriceTimelineSegment): Billing {
  const {
    id: _id,
    valid_from: _from,
    valid_to: _to,
    price_revision_id: _revision,
    source: _source,
    source_id: _sourceId,
    locked: _locked,
    ...billing
  } = segment;
  return billing;
}

/** Project the stored ledger row with the counts and global scope it currently has. */
export function ledgerView(state: DemoState, ledger: Ledger): Ledger {
  const scopes = state.ledgerScopes[ledger.ledger_id] ?? [];
  return {
    ...ledger,
    bound_model_count: state.models.filter((model) => model.price_ledger_id === ledger.ledger_id)
      .length,
    scope_count: scopes.length,
    mapping_count: (state.ledgerMappings[ledger.ledger_id] ?? []).length,
    global_scope: scopes.find((scope) => scope.upstream_id === null) ?? emptyScope(ledger.locked),
  };
}

/** Create a ledger with its empty global scope; a fresh ledger is an unpriced gap. */
export function createLedger(state: DemoState, name: string, bindModelId?: string): Ledger {
  const at = iso(Date.now());
  const id = nextFixtureId(state, "ledger");
  const ledger: Ledger = {
    ledger_id: id,
    name,
    locked: false,
    pricing_version: 1,
    created_at: at,
    updated_at: at,
    archived_at: null,
    archived_by: null,
    archive_reason: null,
    bound_model_count: 0,
    scope_count: 1,
    mapping_count: 0,
  };
  state.priceLedgers = [...state.priceLedgers, ledger];
  state.ledgerScopes[id] = [emptyScope(false)];
  state.ledgerMappings[id] = [];
  state.ledgerTimelines[ledgerTimelineKey(id, null)] = emptyTimeline(
    id,
    null,
    `${fixturePrefix}-ledger-timeline-${id}-${GLOBAL_SCOPE}`,
    1,
  );
  if (bindModelId) bindModelToLedger(state, bindModelId, id);
  return ledgerView(state, ledger);
}

/**
 * Bind one model to a ledger and mirror the ledger's global scope into the
 * model's compatibility fields, the way the server's binding transaction does.
 */
export function bindModelToLedger(state: DemoState, modelId: string, ledgerId: string): boolean {
  const ledger = state.priceLedgers.find((row) => row.ledger_id === ledgerId);
  const model = state.models.find((row) => row.model_id === modelId);
  if (!ledger || !model) return false;
  const at = iso(Date.now());
  const timeline = state.ledgerTimelines[ledgerTimelineKey(ledgerId, null)];
  const current = timeline?.current ?? null;
  const scopes = state.ledgerScopes[ledgerId] ?? [];
  const mappings = state.ledgerMappings[ledgerId] ?? [];
  const bound = {
    ...model,
    price_ledger_id: ledgerId,
    price_ledger_bound_at: at,
    ledger_override_count: scopes.filter((scope) => scope.upstream_id !== null).length,
    ledger_mapping_count: mappings.length,
    updated_at: at,
    timeline_version: timeline?.version ?? model.timeline_version,
    current_price: current,
    next_change: timeline?.next_change ?? null,
    pricing_gap: timeline?.pricing_gap ?? true,
    billing: current
      ? billingOf(current)
      : {
          input_usd_per_mtok: null,
          cached_input_usd_per_mtok: null,
          output_usd_per_mtok: null,
        },
    billing_state: {
      source: current?.source === "price_source" ? ("price_source" as const) : ("manual" as const),
      source_id: current?.source_id ?? null,
      locked: ledger.locked,
      price_revision_id: current?.price_revision_id ?? "",
      revision_created_at: current?.valid_from ?? at,
      updated_at: at,
      pricing_version: timeline?.pricing_version ?? ledger.pricing_version,
      effective_from: current?.valid_from ?? null,
      next_change_at: timeline?.next_change ?? null,
      segment_count: timeline?.segments.length ?? 0,
    },
  };
  state.models = state.models.map((row) => (row.model_id === modelId ? bound : row));
  return true;
}

/** Replace one scope's source mapping; prices stay untouched. */
export function upsertMapping(
  state: DemoState,
  ledgerId: string,
  upstreamId: string | null,
  sourceId: string,
  sourceModelId: string,
): SourceMapping {
  const mapping: SourceMapping = {
    ledger_id: ledgerId,
    upstream_id: upstreamId,
    source_id: sourceId,
    source_model_id: sourceModelId,
    updated_at: iso(Date.now()),
  };
  const mappings = state.ledgerMappings[ledgerId] ?? [];
  state.ledgerMappings[ledgerId] = mappings.some((row) => row.upstream_id === upstreamId)
    ? mappings.map((row) => (row.upstream_id === upstreamId ? mapping : row))
    : [...mappings, mapping];
  state.ledgerScopes[ledgerId] = (state.ledgerScopes[ledgerId] ?? []).map((scope) =>
    scope.upstream_id === upstreamId
      ? { ...scope, source_id: sourceId, source_model_id: sourceModelId }
      : scope,
  );
  return mapping;
}

/** Clear one scope's source mapping. */
export function removeMapping(state: DemoState, ledgerId: string, upstreamId: string | null): void {
  state.ledgerMappings[ledgerId] = (state.ledgerMappings[ledgerId] ?? []).filter(
    (row) => row.upstream_id !== upstreamId,
  );
  state.ledgerScopes[ledgerId] = (state.ledgerScopes[ledgerId] ?? []).map((scope) =>
    scope.upstream_id === upstreamId ? { ...scope, source_id: null, source_model_id: null } : scope,
  );
}

export type LedgerSegmentDraft = Billing & {
  valid_from?: string;
  valid_to?: string | null;
  locked?: boolean;
};

export interface LedgerTimelineDraft {
  expected_version?: number;
  confirm_locked?: boolean;
  confirm_history?: boolean;
  segments?: LedgerSegmentDraft[];
}

export type LedgerPublishResult =
  | { ok: true; timeline: DemoLedgerTimeline }
  | { ok: false; status: number; code: string; message: string };

const BILLING_KEYS = [
  "input_usd_per_mtok",
  "cached_input_usd_per_mtok",
  "cache_write_usd_per_mtok",
  "audio_input_usd_per_mtok",
  "audio_output_usd_per_mtok",
  "reasoning_usd_per_mtok",
  "output_usd_per_mtok",
  "image_input_usd_per_mtok",
  "cached_image_input_usd_per_mtok",
  "image_output_usd_per_mtok",
] as const;

function sameBilling(left: Partial<Billing>, right: Partial<Billing>): boolean {
  return (
    BILLING_KEYS.every((key) => (left[key] ?? null) === (right[key] ?? null)) &&
    JSON.stringify(left.tiers ?? []) === JSON.stringify(right.tiers ?? [])
  );
}

/** Sorted drafts with a concrete `valid_from`; unusable rows are ignored. */
function normalizeDrafts(
  body: LedgerTimelineDraft,
): Array<LedgerSegmentDraft & { valid_from: string }> {
  const drafts: Array<LedgerSegmentDraft & { valid_from: string }> = [];
  for (const segment of Array.isArray(body.segments) ? body.segments : []) {
    if (typeof segment.valid_from !== "string") continue;
    const time = Date.parse(segment.valid_from);
    if (!Number.isFinite(time)) continue;
    drafts.push({ ...segment, valid_from: new Date(time).toISOString() });
  }
  return drafts.sort((left, right) => Date.parse(left.valid_from) - Date.parse(right.valid_from));
}

/**
 * Publish one ledger scope timeline. It mirrors the ledger-scoped contract:
 * version conflicts, the ledger-level lock and immutable history all reject,
 * and a successful publish bumps both the timeline and the ledger version.
 */
export function publishLedgerTimeline(
  state: DemoState,
  ledger: Ledger,
  upstreamId: string | null,
  body: LedgerTimelineDraft,
): LedgerPublishResult {
  if (ledger.archived_at) {
    return {
      ok: false,
      status: 409,
      code: "price_ledger_archived",
      message: "the ledger is archived",
    };
  }
  const key = ledgerTimelineKey(ledger.ledger_id, upstreamId);
  const existing =
    state.ledgerTimelines[key] ??
    emptyTimeline(
      ledger.ledger_id,
      upstreamId,
      `${fixturePrefix}-ledger-timeline-${ledger.ledger_id}-${upstreamId ?? GLOBAL_SCOPE}`,
      ledger.pricing_version,
    );
  if ((body.expected_version ?? 0) !== existing.version) {
    return {
      ok: false,
      status: 409,
      code: "price_timeline_conflict",
      message: "price timeline version is stale",
    };
  }
  if (ledger.locked && body.confirm_locked !== true) {
    return {
      ok: false,
      status: 409,
      code: "price_ledger_locked",
      message: "price ledger is locked",
    };
  }

  const at = Date.now();
  const drafts = normalizeDrafts(body);
  const oldByStart = new Map(existing.segments.map((segment) => [segment.valid_from, segment]));
  const newStarts = new Set(drafts.map((segment) => segment.valid_from));
  const historicalChanged =
    existing.segments.some(
      (segment) => Date.parse(segment.valid_from) < at && !newStarts.has(segment.valid_from),
    ) ||
    drafts.some((segment) => {
      if (Date.parse(segment.valid_from) >= at) return false;
      const old = oldByStart.get(segment.valid_from);
      return !old || !sameBilling(segment, old) || Boolean(segment.locked) !== Boolean(old.locked);
    });
  if (historicalChanged && body.confirm_history !== true) {
    return {
      ok: false,
      status: 409,
      code: "price_history_immutable",
      message: "price history is immutable",
    };
  }

  const segments: PriceTimelineSegment[] = drafts.map((draft, index) => {
    const next = drafts[index + 1];
    const explicitEnd = draft.valid_to ? Date.parse(draft.valid_to) : null;
    const nextStart = next ? Date.parse(next.valid_from) : null;
    const validTo =
      explicitEnd !== null &&
      Number.isFinite(explicitEnd) &&
      (nextStart === null || explicitEnd < nextStart)
        ? new Date(explicitEnd).toISOString()
        : (next?.valid_from ?? null);
    const old = oldByStart.get(draft.valid_from);
    const reuse = old && sameBilling(draft, old) && Boolean(draft.locked) === Boolean(old.locked);
    return {
      ...draft,
      id: nextFixtureId(state, "segment"),
      valid_from: draft.valid_from,
      valid_to: validTo,
      price_revision_id:
        reuse && old?.price_revision_id
          ? old.price_revision_id
          : nextFixtureId(state, "price-revision"),
      source: old?.source ?? "manual",
      source_id: old?.source_id ?? null,
      locked: Boolean(draft.locked),
    };
  });
  const current =
    [...segments]
      .reverse()
      .find(
        (segment) =>
          Date.parse(segment.valid_from) <= at &&
          (segment.valid_to === null || Date.parse(segment.valid_to) > at),
      ) ?? null;
  const nextChange =
    segments.find((segment) => Date.parse(segment.valid_from) > at)?.valid_from ?? null;
  const timeline: DemoLedgerTimeline = {
    ...existing,
    version: existing.version + 1,
    pricing_version: ledger.pricing_version + 1,
    segments,
    current,
    next_change: nextChange,
    pricing_gap: current === null,
  };
  state.ledgerTimelines[key] = timeline;
  ledger.pricing_version += 1;
  ledger.updated_at = iso(at);

  const scopes = state.ledgerScopes[ledger.ledger_id] ?? [];
  const previous = scopes.find((scope) => scope.upstream_id === upstreamId);
  const scope: LedgerScopeSummary = {
    upstream_id: upstreamId,
    scope: upstreamId ? "upstream" : "global",
    current: current ? billingOf(current) : null,
    price_revision_id: current?.price_revision_id ?? null,
    locked: ledger.locked,
    source_id: previous?.source_id ?? null,
    source_model_id: previous?.source_model_id ?? null,
    updated_at: current ? iso(at) : null,
  };
  state.ledgerScopes[ledger.ledger_id] = previous
    ? scopes.map((row) => (row.upstream_id === upstreamId ? scope : row))
    : [...scopes, scope];
  return { ok: true, timeline };
}
