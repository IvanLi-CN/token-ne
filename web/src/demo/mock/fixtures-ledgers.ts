import type { Model } from "../../features/models/api";
import type {
  Billing,
  Ledger,
  LedgerScopeSummary,
  PriceTimelineSegment,
  SourceMapping,
} from "../../lib/api";
import { fixtureId, fixturePrefix, iso } from "./fixture-kit";
import { billingOf, ledgerTimelineKey } from "./ledgers";
import type { DemoLedgerTimeline } from "./state-types";

const HOUR = 3_600_000;

/** Stable ledger identities so bound model fixtures can name them up front. */
export const demoLedgerIds = {
  shared: fixtureId("ledger", 0),
  single: fixtureId("ledger", 1),
  archived: fixtureId("ledger", 2),
} as const;

export interface LedgerFixtureData {
  priceLedgers: Ledger[];
  ledgerScopes: Record<string, LedgerScopeSummary[]>;
  ledgerMappings: Record<string, SourceMapping[]>;
  ledgerTimelines: Record<string, DemoLedgerTimeline>;
}

function billing(input: number, output: number): Billing {
  return {
    input_usd_per_mtok: input,
    cached_input_usd_per_mtok: Number((input / 10).toFixed(2)),
    cache_write_usd_per_mtok: null,
    audio_input_usd_per_mtok: null,
    audio_output_usd_per_mtok: null,
    reasoning_usd_per_mtok: null,
    image_input_usd_per_mtok: null,
    cached_image_input_usd_per_mtok: null,
    image_output_usd_per_mtok: null,
    output_usd_per_mtok: output,
    tiers: [],
  };
}

function segment(
  idSuffix: string,
  validFrom: number,
  price: Billing,
  revision: string,
): PriceTimelineSegment {
  return {
    id: `${fixturePrefix}-ledger-segment-${idSuffix}`,
    valid_from: iso(validFrom),
    valid_to: null,
    price_revision_id: revision,
    source: "manual",
    source_id: null,
    locked: false,
    ...price,
  };
}

function timeline(
  ledgerId: string,
  upstreamId: string | null,
  pricingVersion: number,
  validFrom: number,
  price: Billing,
  revision: string,
  idSuffix: string,
): DemoLedgerTimeline {
  const current = segment(idSuffix, validFrom, price, revision);
  return {
    id: `${fixturePrefix}-ledger-timeline-${idSuffix}`,
    ledger_id: ledgerId,
    model_id: "",
    upstream_id: upstreamId,
    scope: upstreamId ? "upstream" : "global",
    version: 1,
    pricing_version: pricingVersion,
    segments: [current],
    current,
    next_change: null,
    pricing_gap: false,
  };
}

function scopeSummary(
  upstreamId: string | null,
  price: Billing | null,
  revision: string | null,
  locked: boolean,
  updatedAt: string | null,
  mapping: SourceMapping | null,
): LedgerScopeSummary {
  return {
    upstream_id: upstreamId,
    scope: upstreamId ? "upstream" : "global",
    current: price,
    price_revision_id: revision,
    locked,
    source_id: mapping?.source_id ?? null,
    source_model_id: mapping?.source_model_id ?? null,
    updated_at: updatedAt,
  };
}

/**
 * Mirror each bound model's compatibility price fields from its ledger's global
 * scope, so the model edit page and the price region agree in the demo.
 */
function syncBoundModels(models: Model[], data: LedgerFixtureData, now: number): void {
  const updatedAt = iso(now - 2 * HOUR);
  for (const model of models) {
    const ledgerId = model.price_ledger_id;
    if (!ledgerId) continue;
    const ledger = data.priceLedgers.find((row) => row.ledger_id === ledgerId);
    const timeline = data.ledgerTimelines[ledgerTimelineKey(ledgerId, null)];
    if (!ledger || !timeline) continue;
    const current = timeline.current ?? null;
    const scopes = data.ledgerScopes[ledgerId] ?? [];
    const mappings = data.ledgerMappings[ledgerId] ?? [];
    model.price_ledger_bound_at = model.price_ledger_bound_at ?? updatedAt;
    model.timeline_version = timeline.version;
    model.next_change = timeline.next_change ?? null;
    model.pricing_gap = timeline.pricing_gap;
    model.current_price = current;
    model.ledger_override_count = scopes.filter((scope) => scope.upstream_id !== null).length;
    model.ledger_mapping_count = mappings.length;
    model.billing = current
      ? billingOf(current)
      : {
          input_usd_per_mtok: null,
          cached_input_usd_per_mtok: null,
          output_usd_per_mtok: null,
        };
    model.billing_state = {
      source: current?.source === "price_source" ? "price_source" : "manual",
      source_id: current?.source_id ?? null,
      locked: ledger.locked,
      price_revision_id: current?.price_revision_id ?? "",
      revision_created_at: current?.valid_from ?? updatedAt,
      updated_at: updatedAt,
      pricing_version: timeline.pricing_version,
      effective_from: current?.valid_from ?? null,
      next_change_at: timeline.next_change ?? null,
      segment_count: timeline.segments.length,
    };
  }
}

/**
 * Seed the demo's shared ledgers: one shared by two models, one locked ledger
 * bound to a single model, and one archived ledger that only `state=all` shows.
 */
export function buildLedgerFixtures(
  now: number,
  upstreams: Array<{ id: string }>,
  models: Model[],
): LedgerFixtureData {
  const start = Math.floor((now - 96 * HOUR) / HOUR) * HOUR;
  const updatedAt = iso(now - 2 * HOUR);
  const overrideUpstream = upstreams[0]?.id ?? null;

  const sharedPrice = billing(3, 15);
  const overridePrice = billing(2.4, 11);
  const singlePrice = billing(5, 20);
  const archivedPrice = billing(1, 4);

  const sharedRevision = `${fixturePrefix}-price-revision-${demoLedgerIds.shared}`;
  const overrideRevision = `${fixturePrefix}-price-revision-${demoLedgerIds.shared}-${overrideUpstream ?? "override"}`;
  const singleRevision = `${fixturePrefix}-price-revision-${demoLedgerIds.single}`;
  const archivedRevision = `${fixturePrefix}-price-revision-${demoLedgerIds.archived}`;

  const sharedMapping: SourceMapping = {
    ledger_id: demoLedgerIds.shared,
    upstream_id: null,
    source_id: "builtin",
    source_model_id: "zhipuai/glm-5.3",
    updated_at: updatedAt,
  };

  const sharedTimeline = timeline(
    demoLedgerIds.shared,
    null,
    3,
    start,
    sharedPrice,
    sharedRevision,
    `${demoLedgerIds.shared}-${"global"}`,
  );
  const overrideTimeline = overrideUpstream
    ? timeline(
        demoLedgerIds.shared,
        overrideUpstream,
        3,
        start,
        overridePrice,
        overrideRevision,
        `${demoLedgerIds.shared}-${overrideUpstream}`,
      )
    : null;
  const singleTimeline = timeline(
    demoLedgerIds.single,
    null,
    2,
    start,
    singlePrice,
    singleRevision,
    `${demoLedgerIds.single}-${"global"}`,
  );
  const archivedTimeline = timeline(
    demoLedgerIds.archived,
    null,
    1,
    start,
    archivedPrice,
    archivedRevision,
    `${demoLedgerIds.archived}-${"global"}`,
  );

  const priceLedgers: Ledger[] = [
    {
      ledger_id: demoLedgerIds.shared,
      name: "共享演示台账",
      locked: false,
      pricing_version: 3,
      created_at: iso(now - 240 * HOUR),
      updated_at: updatedAt,
      archived_at: null,
      archived_by: null,
      archive_reason: null,
      bound_model_count: 2,
      scope_count: overrideTimeline ? 2 : 1,
      mapping_count: 1,
    },
    {
      ledger_id: demoLedgerIds.single,
      name: "Orion 独立台账",
      locked: true,
      pricing_version: 2,
      created_at: iso(now - 168 * HOUR),
      updated_at: updatedAt,
      archived_at: null,
      archived_by: null,
      archive_reason: null,
      bound_model_count: 1,
      scope_count: 1,
      mapping_count: 0,
    },
    {
      ledger_id: demoLedgerIds.archived,
      name: "归档演示台账",
      locked: false,
      pricing_version: 1,
      created_at: iso(now - 480 * HOUR),
      updated_at: iso(now - 48 * HOUR),
      archived_at: iso(now - 24 * HOUR),
      archived_by: `${fixturePrefix}-admin-operator`,
      archive_reason: "已合并到共享演示台账",
      bound_model_count: 0,
      scope_count: 1,
      mapping_count: 0,
    },
  ];

  const ledgerScopes: Record<string, LedgerScopeSummary[]> = {
    [demoLedgerIds.shared]: [
      scopeSummary(null, sharedPrice, sharedRevision, false, updatedAt, sharedMapping),
      ...(overrideTimeline && overrideUpstream
        ? [scopeSummary(overrideUpstream, overridePrice, overrideRevision, false, updatedAt, null)]
        : []),
    ],
    [demoLedgerIds.single]: [
      scopeSummary(null, singlePrice, singleRevision, true, updatedAt, null),
    ],
    [demoLedgerIds.archived]: [
      scopeSummary(null, archivedPrice, archivedRevision, false, iso(now - 48 * HOUR), null),
    ],
  };

  const ledgerMappings: Record<string, SourceMapping[]> = {
    [demoLedgerIds.shared]: [sharedMapping],
    [demoLedgerIds.single]: [],
    [demoLedgerIds.archived]: [],
  };

  const ledgerTimelines: Record<string, DemoLedgerTimeline> = {
    [ledgerTimelineKey(demoLedgerIds.shared, null)]: sharedTimeline,
    [ledgerTimelineKey(demoLedgerIds.single, null)]: singleTimeline,
    [ledgerTimelineKey(demoLedgerIds.archived, null)]: archivedTimeline,
  };
  if (overrideTimeline && overrideUpstream) {
    ledgerTimelines[ledgerTimelineKey(demoLedgerIds.shared, overrideUpstream)] = overrideTimeline;
  }

  const data: LedgerFixtureData = {
    priceLedgers,
    ledgerScopes,
    ledgerMappings,
    ledgerTimelines,
  };
  syncBoundModels(models, data, now);
  return data;
}
