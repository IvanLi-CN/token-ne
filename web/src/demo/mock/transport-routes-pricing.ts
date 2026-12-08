import { fixturePrefix, nextFixtureId } from "./fixture-kit";
import { syncLedgerFromModelTimeline, upsertMapping } from "./ledgers";
import type { DemoState } from "./state-types";
import { failure, json, notFound, type Route } from "./transport-http";

function timelineForModel(state: DemoState, model: DemoState["models"][number]) {
  const saved = state.timelines[model.model_id];
  if (saved) return saved;
  const current = model.current_price ?? null;
  return {
    id: `${fixturePrefix}-timeline-${model.model_id}`,
    model_id: model.model_id,
    upstream_id: null,
    scope: "global" as const,
    version: model.timeline_version ?? 1,
    pricing_version: model.billing_state?.pricing_version ?? 1,
    segments: current ? [current] : [],
    current,
    next_change: model.next_change ?? null,
    pricing_gap: model.pricing_gap ?? !current,
  };
}

function advanceRecalcBatches(state: DemoState) {
  const now = Date.now();
  for (const batch of state.recalcBatches) {
    if (batch.status !== "queued" || now - Date.parse(batch.updated_at) < 3000) continue;
    batch.status = "completed";
    batch.updated_at = new Date(now).toISOString();
    batch.jobs = (batch.jobs ?? []).map((job) => ({
      ...job,
      status: "completed" as const,
      scanned: Math.max(job.scanned, 1),
      updated: Math.max(job.updated, 1),
    }));
  }
}

export const pricingRoutes: Route[] = [
  {
    method: "GET",
    pattern: /^\/pricing\/timelines$/,
    handler: (state) => json({ data: state.models.map((model) => timelineForModel(state, model)) }),
  },
  {
    method: "GET",
    pattern: /^\/models\/([^/]+)\/price-timeline$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const model = state.models.find((row) => row.model_id === id);
      return model ? json(timelineForModel(state, model)) : notFound("模型");
    },
  },
  {
    method: "PUT",
    pattern: /^\/models\/([^/]+)\/price-timeline$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[2]);
      const model = state.models.find((row) => row.model_id === id);
      if (!model) return notFound("模型");
      const body = call.body as {
        expected_version?: number;
        confirm_locked?: boolean;
        confirm_history?: boolean;
        source_mapping?: { source_id: string; source_model_id: string };
        segments?: Array<
          Record<string, unknown> & {
            valid_from?: string;
            valid_to?: string | null;
            locked?: boolean;
          }
        >;
      };
      const timeline = timelineForModel(state, model);
      if (body.expected_version !== timeline.version) {
        return failure(409, "price_timeline_conflict", "price timeline version is stale", [
          { path: "expected_version", reason: "reload the timeline and retry" },
        ]);
      }
      const at = Date.now();
      const sorted = [...(body.segments ?? [])].sort(
        (a, b) => Date.parse(String(a.valid_from)) - Date.parse(String(b.valid_from)),
      );
      const billingKeys = [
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
      const effectiveEnd = (
        segment: Record<string, unknown>,
        next: Record<string, unknown> | undefined,
      ) => {
        const explicit = segment.valid_to ? Date.parse(String(segment.valid_to)) : null;
        const nextStart = next ? Date.parse(String(next.valid_from)) : null;
        return explicit !== null && (nextStart === null || explicit < nextStart)
          ? explicit
          : nextStart;
      };
      const sameBilling = (left: Record<string, unknown>, right: Record<string, unknown>) =>
        billingKeys.every((key) => left[key] === right[key]) &&
        JSON.stringify(left.tiers) === JSON.stringify(right.tiers);
      const oldByStart = new Map(
        timeline.segments.map(
          (segment, index) => [segment.valid_from, { segment, index }] as const,
        ),
      );
      const newStarts = new Set(sorted.map((segment) => String(segment.valid_from)));
      const historicalChanged =
        sorted.some((segment, index) => {
          const start = Date.parse(String(segment.valid_from));
          if (!(start < at)) return false;
          const old = oldByStart.get(String(segment.valid_from));
          if (!old) return true;
          return (
            !sameBilling(segment, old.segment as unknown as Record<string, unknown>) ||
            Boolean(segment.locked) !== Boolean(old.segment.locked) ||
            effectiveEnd(segment, sorted[index + 1]) !==
              effectiveEnd(
                old.segment as unknown as Record<string, unknown>,
                timeline.segments[old.index + 1] as unknown as Record<string, unknown>,
              )
          );
        }) ||
        timeline.segments.some(
          (segment) => Date.parse(segment.valid_from) < at && !newStarts.has(segment.valid_from),
        );
      if (historicalChanged && body.confirm_history !== true) {
        return failure(409, "price_history_immutable", "price history is immutable", [
          { path: "confirm_history", reason: "confirm the historical rewrite and retry" },
        ]);
      }
      const samePlan =
        sorted.length === timeline.segments.length &&
        sorted.every((segment, index) => {
          const old = timeline.segments[index] as unknown as Record<string, unknown>;
          const next = segment as unknown as Record<string, unknown>;
          return (
            Date.parse(String(segment.valid_from)) === Date.parse(String(old.valid_from)) &&
            effectiveEnd(next, sorted[index + 1]) ===
              effectiveEnd(
                old,
                timeline.segments[index + 1] as unknown as Record<string, unknown>,
              ) &&
            sameBilling(next, old)
          );
        });
      const lockChanged = sorted.some(
        (segment, index) => Boolean(segment.locked) !== Boolean(timeline.segments[index]?.locked),
      );
      const profileLocked = timeline.segments.some((segment) => segment.locked);
      if ((!samePlan || lockChanged) && profileLocked && body.confirm_locked !== true) {
        return failure(409, "price_profile_locked", "price profile is locked", [
          { path: "confirm_locked", reason: "confirm the locked profile change and retry" },
        ]);
      }
      if (samePlan) {
        const mapped = timeline.segments.map((segment, index) => ({
          ...segment,
          locked: Boolean(sorted[index]?.locked),
        }));
        const currentIndex = timeline.current
          ? mapped.findIndex((segment) => segment.valid_from === timeline.current?.valid_from)
          : -1;
        const current = currentIndex >= 0 ? mapped[currentIndex] : null;
        const nextTimeline = {
          ...timeline,
          segments: mapped,
          current,
        } as typeof timeline;
        state.timelines[id] = nextTimeline;
        syncLedgerFromModelTimeline(state, id);
        model.current_price = current as typeof model.current_price;
        const updatedAt = new Date().toISOString();
        model.updated_at = updatedAt;
        model.billing_state = model.billing_state
          ? {
              ...model.billing_state,
              locked:
                current?.locked ??
                (sorted.length > 0 ? Boolean(sorted[0].locked) : model.billing_state.locked),
              updated_at: updatedAt,
            }
          : model.billing_state;
        return { response: json(nextTimeline), label: `更新时间轴锁定状态 ${id}` };
      }
      const derived = sorted.map((segment, index) => {
        const next = sorted[index + 1];
        const explicit = segment.valid_to ? Date.parse(String(segment.valid_to)) : null;
        const nextStart = next ? Date.parse(String(next.valid_from)) : null;
        return {
          ...segment,
          valid_to:
            explicit !== null && (nextStart === null || explicit < nextStart)
              ? String(segment.valid_to)
              : (next?.valid_from ?? null),
        };
      });
      const merged: Array<Record<string, unknown>> = [];
      for (const segment of derived) {
        const previous = merged[merged.length - 1];
        if (
          previous &&
          previous.valid_to != null &&
          Date.parse(String(previous.valid_to)) === Date.parse(String(segment.valid_from)) &&
          Date.parse(String(segment.valid_from)) > at &&
          sameBilling(previous, segment) &&
          Boolean(previous.locked) === Boolean(segment.locked)
        ) {
          previous.valid_to = segment.valid_to ?? null;
          continue;
        }
        merged.push({ ...segment });
      }
      const segments: Array<Record<string, unknown>> = merged.map((segment) => {
        const old = oldByStart.get(String(segment.valid_from));
        const reuse =
          old &&
          sameBilling(segment, old.segment as unknown as Record<string, unknown>) &&
          Boolean(segment.locked) === Boolean(old.segment.locked);
        return {
          ...segment,
          id: nextFixtureId(state, "segment"),
          price_revision_id:
            reuse && old?.segment.price_revision_id
              ? old.segment?.price_revision_id
              : nextFixtureId(state, "price-revision"),
        };
      });
      const current =
        [...segments]
          .reverse()
          .find(
            (segment) =>
              Date.parse(String(segment.valid_from)) <= at &&
              (segment.valid_to === null || Date.parse(String(segment.valid_to)) > at),
          ) ?? null;
      const nextChange =
        (segments.find((segment) => Date.parse(String(segment.valid_from)) > at)?.valid_from as
          | string
          | undefined) ?? null;
      const nextTimeline = {
        ...timeline,
        version: timeline.version + 1,
        pricing_version: timeline.pricing_version + 1,
        segments,
        current,
        next_change: nextChange ?? null,
        pricing_gap: current === null,
      } as unknown as typeof timeline;
      const updatedAt = new Date().toISOString();
      state.timelines[id] = nextTimeline;
      if (model.price_ledger_id && body.source_mapping) {
        upsertMapping(
          state,
          model.price_ledger_id,
          null,
          body.source_mapping.source_id,
          body.source_mapping.source_model_id,
        );
      }
      syncLedgerFromModelTimeline(state, id);
      state.recalcBatches = [
        {
          id: `${fixturePrefix}-recalc-${state.recalcBatches.length + 1}`,
          origin: "auto",
          actor: null,
          requested_models: [id],
          all_models: false,
          from_at: null,
          to_at: null,
          force: false,
          status: "queued",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          jobs: [],
        } as unknown as (typeof state.recalcBatches)[number],
        ...state.recalcBatches,
      ];
      model.timeline_version = nextTimeline.version;
      model.updated_at = updatedAt;
      model.current_price = current as typeof model.current_price;
      model.pricing_gap = nextTimeline.pricing_gap;
      model.next_change = nextChange ?? null;
      if (current) {
        const currentFields = current as Record<string, unknown>;
        const {
          valid_from: _from,
          valid_to: _to,
          price_revision_id: _revision,
          source,
          source_id,
          locked,
          id: _id,
          ...billing
        } = currentFields;
        model.billing = billing as unknown as typeof model.billing;
        model.billing_state = {
          source: source === "price_source" ? "price_source" : "manual",
          source_id: (source_id as string | null | undefined) ?? null,
          locked: Boolean(locked),
          price_revision_id: String(currentFields.price_revision_id),
          revision_created_at: updatedAt,
          updated_at: updatedAt,
          pricing_version: nextTimeline.pricing_version,
          effective_from: String(currentFields.valid_from),
          next_change_at: nextChange ?? null,
          segment_count: segments.length,
        };
      } else {
        model.billing = {
          input_usd_per_mtok: null,
          cached_input_usd_per_mtok: null,
          output_usd_per_mtok: null,
        };
        model.billing_state = {
          ...(model.billing_state ?? {
            source: "manual",
            source_id: null,
            locked: false,
            price_revision_id: "",
            revision_created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }),
          pricing_version: nextTimeline.pricing_version,
          updated_at: updatedAt,
          effective_from: null,
          next_change_at: nextChange ?? null,
          segment_count: segments.length,
        };
      }
      return {
        response: json(nextTimeline),
        label: `发布时间轴 ${id}`,
      };
    },
  },
  {
    method: "GET",
    pattern: /^\/pricing\/recalc\/batches$/,
    handler: (state) => {
      advanceRecalcBatches(state);
      return json({ data: state.recalcBatches });
    },
  },
  {
    method: "GET",
    pattern: /^\/pricing\/recalc\/batches\/([^/]+)$/,
    handler: (state, call) => {
      advanceRecalcBatches(state);
      const id = decodeURIComponent(call.path.split("/")[4]);
      const batch = state.recalcBatches.find((row) => row.id === id);
      return batch ? json(batch) : notFound("重算批次");
    },
  },
  {
    method: "POST",
    pattern: /^\/pricing\/recalc$/,
    handler: (state, call) => {
      const body = call.body as {
        models?: string[];
        all_models?: boolean;
        from_at?: string | null;
        to_at?: string | null;
        force?: boolean;
      };
      const now = new Date().toISOString();
      const batch = {
        id: `${fixturePrefix}-recalc-${state.recalcBatches.length + 1}`,
        origin: "manual" as const,
        actor: null,
        requested_models: body.all_models
          ? state.models.map((model) => model.model_id)
          : (body.models ?? []),
        all_models: Boolean(body.all_models),
        from_at: body.from_at ?? null,
        to_at: body.to_at ?? null,
        force: Boolean(body.force),
        status: "queued" as const,
        created_at: now,
        updated_at: now,
        jobs: [],
      };
      state.recalcBatches = [batch, ...state.recalcBatches];
      return { response: json(batch, 202), label: "创建重算批次" };
    },
  },
  {
    method: "POST",
    pattern: /^\/pricing\/recalc\/batches\/([^/]+)\/(cancel|retry)$/,
    handler: (state, call) => {
      const id = decodeURIComponent(call.path.split("/")[4]);
      const action = call.path.split("/")[5];
      const batch = state.recalcBatches.find((row) => row.id === id);
      if (!batch) return notFound("重算批次");
      batch.status = action === "cancel" ? "cancelled" : "queued";
      batch.updated_at = new Date().toISOString();
      return { response: json(batch), label: `${action === "cancel" ? "取消" : "重试"}重算批次` };
    },
  },
];
