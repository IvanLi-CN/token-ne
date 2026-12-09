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
  // The saved model timeline belongs to the previous ledger; drop it so the
  // editor derives the new ledger's global scope instead of serving stale rows.
  delete state.timelines[modelId];
  return true;
}

/**
 * Mirror a model-scope publish into the bound ledger's view: a global publish
 * changes the ledger's global scope, version and every bound model's price.
 */
export function syncLedgerFromModelTimeline(state: DemoState, modelId: string) {
  const model = state.models.find((row) => row.model_id === modelId);
  const ledgerId = model?.price_ledger_id;
  if (!model || !ledgerId) return;
  const saved = state.timelines[modelId];
  if (!saved || saved.upstream_id) return;
  const ledger = state.priceLedgers.find((row) => row.ledger_id === ledgerId);
  if (!ledger) return;
  const at = iso(Date.now());
  ledger.pricing_version += 1;
  ledger.updated_at = at;
  state.ledgerTimelines[ledgerTimelineKey(ledgerId, null)] = {
    ...saved,
    ledger_id: ledgerId,
    pricing_version: ledger.pricing_version,
  } as DemoLedgerTimeline;
  const scopes = state.ledgerScopes[ledgerId] ?? [];
  const previous = scopes.find((scope) => scope.upstream_id === null);
  const current = saved.current ?? null;
  const row: LedgerScopeSummary = {
    upstream_id: null,
    scope: "global",
    current: current ? billingOf(current) : null,
    price_revision_id: current?.price_revision_id ?? null,
    locked: ledger.locked,
    source_id: previous?.source_id ?? null,
    source_model_id: previous?.source_model_id ?? null,
    updated_at: current ? at : null,
  };
  state.ledgerScopes[ledgerId] = previous
    ? scopes.map((scope) => (scope.upstream_id === null ? row : scope))
    : [row, ...scopes];
  // Every bound model serves the ledger's global scope; mirror the publish so
  // the siblings do not keep the old derived timeline.
  state.models = state.models.map((candidate) => {
    if (candidate.price_ledger_id !== ledgerId) return candidate;
    return {
      ...candidate,
      current_price: current,
      next_change: saved.next_change ?? null,
      pricing_gap: saved.pricing_gap,
      timeline_version: saved.version,
      billing: current
        ? billingOf(current)
        : {
            input_usd_per_mtok: null,
            cached_input_usd_per_mtok: null,
            output_usd_per_mtok: null,
          },
      billing_state: {
        ...(candidate.billing_state ?? {
          source: "manual" as const,
          source_id: null,
          locked: false,
          price_revision_id: "",
          revision_created_at: at,
          updated_at: at,
        }),
        locked: ledger.locked,
        price_revision_id: current?.price_revision_id ?? "",
        effective_from: current?.valid_from ?? null,
        next_change_at: saved.next_change ?? null,
        segment_count: saved.segments.length,
        pricing_version: ledger.pricing_version,
        updated_at: at,
      },
    };
  });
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
