import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { FieldFailure } from "../../components/field-errors";
import { Money } from "../../components/price";
import { Button, StatusBadge, Switch } from "../../components/primitives";
import {
  ApiError,
  type Billing,
  type PriceTimeline,
  type PriceTimelineInput,
  priceLedgersApi,
  pricesApi,
  type SourceModel,
} from "../../lib/api";
import { formatHour } from "../../lib/format";
import { queryKeys } from "../../lib/query-client";
import { ActionGroup, Editor, errorMessage, Field } from "../models/management";
import { priceFields, sourceLabels } from "./fields";
import { SourceFillControl, type SourceFillSummary } from "./source-fill";
import {
  billingValue,
  cloneSegment,
  type DraftSegment,
  defaultViewport,
  fromLocalInput,
  HOUR,
  isCurrentIndex,
  iso,
  localInput,
  MAX_VIEW,
  MIN,
  ms,
  newDraftUid,
  pickBilling,
  snapLocalHour,
  withBilling,
} from "./timeline-model";
import { TimelineStrip } from "./timeline-strip";

function clampDraftStart({
  value,
  segments,
  selected,
  now,
  historyMode,
}: {
  value: string;
  segments: DraftSegment[];
  selected: number;
  now: number;
  historyMode: boolean;
}): string | null {
  const raw = ms(value);
  if (raw === null) return null;
  const current = isCurrentIndex(segments, selected, now);
  const previousStart = selected > 0 ? ms(segments[selected - 1].valid_from) : null;
  const followingStart =
    selected + 1 < segments.length ? ms(segments[selected + 1].valid_from) : null;
  const min = Math.max(
    historyMode ? now - MAX_VIEW : current ? now - 5 * MIN : now,
    previousStart === null ? Number.NEGATIVE_INFINITY : previousStart + HOUR,
  );
  const max = Math.min(
    now + MAX_VIEW,
    followingStart === null ? Number.POSITIVE_INFINITY : followingStart - HOUR,
  );
  if (max <= min) return null;
  const snapped = snapLocalHour(raw);
  const minHour = snapLocalHour(min);
  const maxHour = snapLocalHour(max);
  const lower = minHour < min ? minHour + HOUR : minHour;
  const upper = maxHour > max ? maxHour - HOUR : maxHour;
  if (upper < lower) return null;
  return iso(Math.min(Math.max(snapped, lower), upper));
}

/**
 * Writes a source row's non-null dimensions into one draft segment. A `null`
 * source dimension is unknown, so the draft keeps its own value.
 */
function withSourceBilling(
  segments: DraftSegment[],
  index: number,
  billing: Billing,
): { segments: DraftSegment[]; filled: number; missing: number } {
  const source = billing as unknown as Record<string, number | null | undefined>;
  const provided = priceFields.filter(([key]) => source[key] != null);
  const next = segments.map(cloneSegment);
  const target = next[index];
  if (target) {
    const fields = target as unknown as Record<string, number | null>;
    for (const [key] of provided) fields[key] = source[key] ?? null;
  }
  return {
    segments: next,
    filled: provided.length,
    missing: priceFields.length - provided.length,
  };
}

// biome-ignore lint/complexity/noExcessiveLinesPerFunction lint/complexity/noExcessiveCognitiveComplexity: the drawer owns one draft state machine and its confirmation paths.
export function PriceTimelineDrawer({
  modelId,
  upstreamId,
  ledgerId,
  affectedModels,
  ledgerLocked,
  onLedgerLockChange,
  title,
  onClose,
  inline,
  onSaved,
  onDirtyChange,
  readOnly = false,
}: {
  modelId: string;
  upstreamId?: string;
  /** The ledger the model is bound to; source mapping and fill act on it. */
  ledgerId?: string;
  /** Every model bound to the ledger; a publish queues their recalculation. */
  affectedModels?: string[];
  /** Ledger-level lock; it covers the global scope and every upstream override. */
  ledgerLocked?: boolean;
  onLedgerLockChange?: () => Promise<void>;
  title: string;
  onClose?: () => void;
  inline?: boolean;
  onSaved: () => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  /** Preview the bound ledger's timeline without accepting draft edits. */
  readOnly?: boolean;
}) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ["price-timeline", modelId, upstreamId ?? "global"],
    queryFn: ({ signal }) => pricesApi.timeline(modelId, upstreamId, signal),
  });
  const [segments, setSegments] = useState<DraftSegment[]>([]);
  const [version, setVersion] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);
  // The arrow hangs on the divider level with the selected row, so its centre
  // is measured from the row rather than pinned to a guessed offset.
  const editorRef = useRef<HTMLElement | null>(null);
  const selectedRowRef = useRef<HTMLButtonElement | null>(null);
  const [arrowTop, setArrowTop] = useState<number | null>(null);
  const [dirty, setDirty] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [confirmLocked, setConfirmLocked] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [historyMode, setHistoryMode] = useState(false);
  const [historyConfirmOpen, setHistoryConfirmOpen] = useState(false);
  const [reloadConfirmOpen, setReloadConfirmOpen] = useState(false);
  const [reason, setReason] = useState("Web 时间轴编辑");
  const [notice, setNotice] = useState<string>();
  const [fill, setFill] = useState<SourceFillSummary>();
  const [mappingDraft, setMappingDraft] = useState<{ sourceId: string; sourceModelId: string }>();
  const [lockConfirm, setLockConfirm] = useState<boolean | null>(null);
  const [lockPending, setLockPending] = useState(false);
  const [lockError, setLockError] = useState<unknown>();
  const pendingHistory = useRef(false);
  const [viewport, setViewport] = useState(defaultViewport);
  const initialized = useRef(false);

  const loadTimeline = useCallback((data: PriceTimeline) => {
    setSegments(data.segments.map(cloneSegment));
    setVersion(data.version);
    setSelected(
      data.current
        ? data.segments.findIndex((seg) => seg.valid_from === data.current?.valid_from)
        : null,
    );
    setDirty(false);
    initialized.current = true;
  }, []);

  useEffect(() => {
    if (!query.data) return;
    if (initialized.current && dirty) return;
    loadTimeline(query.data);
  }, [query.data, dirty, loadTimeline]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const now = Date.now();
  const windowStart = viewport.start;
  const windowEnd = viewport.end;
  const selectedIndex = selected ?? -1;
  const selectedSegment = selected !== null ? segments[selected] : undefined;
  const selectedStart = selectedSegment ? ms(selectedSegment.valid_from) : null;
  const selectedCurrent = selectedSegment ? isCurrentIndex(segments, selectedIndex, now) : false;
  const selectedFuture = selectedStart !== null && selectedStart >= now;
  // Only a newly inserted draft, a future segment, or an explicit history
  // edit is writable. An existing current segment is immutable at its start.
  const canEditBilling =
    !readOnly && (historyMode || selectedFuture || selectedSegment?.draft === true);
  // Read-only preview and in-flight saves freeze every write control.
  const editDisabled = pending || readOnly;
  const canRemove =
    !readOnly &&
    selectedSegment !== undefined &&
    segments.length > 1 &&
    (historyMode || selectedFuture || selectedSegment.draft === true);
  const affectedRange = (() => {
    const saved = query.data?.segments ?? [];
    const savedByStart = new Map(saved.map((seg) => [ms(seg.valid_from), seg]));
    const draftByStart = new Map(segments.map((seg) => [ms(seg.valid_from), seg]));
    const starts = [...new Set([...savedByStart.keys(), ...draftByStart.keys()])]
      .filter((start): start is number => start !== null)
      .sort((a, b) => a - b);
    const changed = starts.filter((start) => {
      const before = savedByStart.get(start);
      const after = draftByStart.get(start);
      if (!before || !after) return true;
      return (
        before.id !== after.id ||
        before.valid_to !== after.valid_to ||
        before.locked !== after.locked ||
        JSON.stringify(pickBilling(before)) !== JSON.stringify(pickBilling(after))
      );
    });
    if (changed.length === 0) return "影响整个时间轴。";
    const start = changed[0];
    const last = changed[changed.length - 1];
    if (start === undefined || last === undefined) return "影响整个时间轴。";
    const end = starts.find((candidate) => candidate > last);
    return `影响区间：${formatHour(iso(start))} 至 ${end ? formatHour(iso(end)) : "开放"}。`;
  })();

  function mutate(next: DraftSegment[], index?: number) {
    setSegments(next);
    setDirty(true);
    if (index !== undefined) setSelected(index);
  }

  function moveStart(uid: string, value: number) {
    if (pending) return;
    const next = segments.map(cloneSegment);
    const index = next.findIndex((seg) => seg.uid === uid);
    if (index < 0) return;
    const segment = next[index];
    const current = isCurrentIndex(next, index, now);
    const previousStart = index > 0 ? ms(next[index - 1].valid_from) : null;
    const followingStart = index + 1 < next.length ? ms(next[index + 1].valid_from) : null;
    const min = Math.max(
      historyMode ? windowStart : current ? now - 5 * MIN : now,
      previousStart === null ? Number.NEGATIVE_INFINITY : previousStart + HOUR,
    );
    const max = Math.min(
      windowEnd - MIN,
      followingStart === null ? Number.POSITIVE_INFINITY : followingStart - HOUR,
    );
    if (max <= min) return;
    const snapped = snapLocalHour(value);
    const minHour = snapLocalHour(min);
    const maxHour = snapLocalHour(max);
    const lower = minHour < min ? minHour + HOUR : minHour;
    const upper = maxHour > max ? maxHour - HOUR : maxHour;
    if (upper < lower) return;
    const clamped = Math.min(Math.max(snapped, lower), upper);
    const oldStart = ms(segment.valid_from);
    const previous = next[index - 1];
    segment.valid_from = iso(clamped);
    if (previous && oldStart !== null && ms(previous.valid_to) === oldStart) {
      previous.valid_to = null;
    }
    if (ms(segment.valid_to) !== null && (ms(segment.valid_to) ?? 0) <= clamped) {
      segment.valid_to = null;
    }
    next.sort((a, b) => (ms(a.valid_from) ?? 0) - (ms(b.valid_from) ?? 0));
    const nextIndex = next.findIndex((seg) => seg.uid === uid);
    mutate(next, nextIndex);
  }

  function resetViewport() {
    setViewport(defaultViewport());
  }

  async function reloadTimeline() {
    const fresh = await query.refetch();
    if (fresh.data) loadTimeline(fresh.data);
    setFill(undefined);
    setMappingDraft(undefined);
    setError(undefined);
  }

  function insertAtNow() {
    const at = Date.now();
    const local = new Date(at);
    local.setSeconds(0, 0);
    local.setMinutes(0, 0);
    if (at - local.getTime() > 0) local.setHours(local.getHours() + 1);
    let hour = local.getTime();
    const next = segments.map(cloneSegment);
    next.sort((a, b) => (ms(a.valid_from) ?? 0) - (ms(b.valid_from) ?? 0));
    const coveringIndex = next.findIndex((_, index) => isCurrentIndex(next, index, at));
    const coveringStart = coveringIndex >= 0 ? ms(next[coveringIndex].valid_from) : null;
    while (coveringStart !== null && hour <= coveringStart) hour += HOUR;
    while (true) {
      const existingIndex = next.findIndex((seg) => ms(seg.valid_from) === hour);
      if (existingIndex < 0) break;
      const existing = next[existingIndex];
      if (historyMode || existing.draft || (ms(existing.valid_from) ?? 0) >= at) {
        setSelected(existingIndex);
        return;
      }
      hour += HOUR;
    }
    const nowIso = iso(hour);
    const currentIndex = next.findIndex((_, index) => isCurrentIndex(next, index, hour));
    const source =
      (currentIndex >= 0 ? next[currentIndex] : next[next.length - 1]) ?? ({} as DraftSegment);
    const inserted: DraftSegment = {
      ...pickBilling(source),
      uid: newDraftUid(),
      valid_from: nowIso,
      valid_to: null,
      locked: source.locked ?? false,
      draft: true,
    };
    next.push(inserted);
    next.sort((a, b) => (ms(a.valid_from) ?? 0) - (ms(b.valid_from) ?? 0));
    mutate(
      next,
      next.findIndex((seg) => seg.uid === inserted.uid),
    );
  }

  function removeSelected() {
    if (selected === null || !canRemove) return;
    const next = segments.map(cloneSegment);
    next.splice(selected, 1);
    if (selected > 0 && selected <= next.length) {
      next[selected - 1] = { ...next[selected - 1], valid_to: null };
    }
    setSegments(next);
    setDirty(true);
    setSelected(next.length > 0 ? Math.max(0, selected - 1) : null);
  }

  function updateSelected(patch: Partial<DraftSegment>) {
    if (selected === null) return;
    let normalized = patch;
    if (patch.valid_from !== undefined) {
      const validFrom = clampDraftStart({
        value: patch.valid_from,
        segments,
        selected,
        now,
        historyMode,
      });
      if (validFrom === null) return;
      normalized = { ...patch, valid_from: validFrom };
    }
    const next = segments.map(cloneSegment);
    const uid = next[selected].uid;
    const oldStart = ms(next[selected].valid_from);
    next[selected] = { ...next[selected], ...normalized };
    if (normalized.valid_from !== undefined) {
      const start = ms(next[selected].valid_from);
      const previous = selected > 0 ? next[selected - 1] : undefined;
      if (previous && oldStart !== null && ms(previous.valid_to) === oldStart) {
        previous.valid_to = null;
      }
      if (
        start !== null &&
        ms(next[selected].valid_to) !== null &&
        (ms(next[selected].valid_to) ?? 0) <= start
      ) {
        next[selected].valid_to = null;
      }
      next.sort((a, b) => (ms(a.valid_from) ?? 0) - (ms(b.valid_from) ?? 0));
      setSelected(next.findIndex((seg) => seg.uid === uid));
    }
    setSegments(next);
    setDirty(true);
  }

  // Source fill writes the chosen row's non-null dimensions into the selected
  // draft and records the scope mapping. It never saves a timeline, creates a
  // revision or queues a recalculation; missing dimensions keep the draft value.
  function applySource(sourceId: string, row: SourceModel) {
    if (readOnly || selected === null || !canEditBilling) return;
    const applied = withSourceBilling(segments, selected, row.billing);
    setSegments(applied.segments);
    setDirty(true);
    setFill({
      sourceModelId: row.source_model_id,
      filled: applied.filled,
      missing: applied.missing,
    });
    // The mapping is a draft action: it is published together with the
    // timeline, never on its own, so discarding the draft leaves no audit or
    // mapping change behind.
    setMappingDraft({ sourceId, sourceModelId: row.source_model_id });
  }

  // The ledger lock covers every scope; it is not a per-segment flag.
  async function applyLedgerLock() {
    if (!ledgerId || lockConfirm === null || lockPending) return;
    setLockPending(true);
    setLockError(undefined);
    try {
      if (lockConfirm) await priceLedgersApi.lock(ledgerId);
      else await priceLedgersApi.unlock(ledgerId);
      setLockConfirm(null);
      await onLedgerLockChange?.();
    } catch (failure) {
      setLockError(failure);
    } finally {
      setLockPending(false);
    }
  }

  async function save(confirm: boolean, confirmHistory: boolean) {
    if (pending) return;
    const sorted = [...segments].sort((a, b) => (ms(a.valid_from) ?? 0) - (ms(b.valid_from) ?? 0));
    for (let i = 0; i < sorted.length; i += 1) {
      const start = ms(sorted[i].valid_from);
      if (start === null) {
        setError(new Error("每个价格都必须有开始时间"));
        return;
      }
      if (i > 0 && start <= (ms(sorted[i - 1].valid_from) ?? 0)) {
        setError(new Error("同一个开始时间不能有两个价格"));
        return;
      }
    }
    const lockedProfile =
      query.data?.current?.locked === true ||
      (query.data?.segments ?? []).some((seg) => seg.locked);
    if (!confirm && lockedProfile) {
      pendingHistory.current = pendingHistory.current || confirmHistory;
      setHistoryConfirmOpen(false);
      setConfirmLocked(true);
      setConfirmOpen(true);
      return;
    }
    const inputs = sorted.map((seg, index) => {
      const next = sorted[index + 1];
      const keepGap =
        seg.valid_to != null &&
        (next == null || (ms(seg.valid_to) ?? 0) < (ms(next.valid_from) ?? 0));
      return {
        ...pickBilling(seg),
        valid_from: seg.valid_from,
        valid_to: keepGap ? seg.valid_to : null,
        locked: seg.locked,
      };
    });
    const body: PriceTimelineInput = {
      expected_version: version,
      reason,
      confirm_locked: confirm,
      confirm_history: confirmHistory,
      segments: inputs,
      source_mapping: mappingDraft
        ? { source_id: mappingDraft.sourceId, source_model_id: mappingDraft.sourceModelId }
        : undefined,
    };
    setPending(true);
    setError(undefined);
    try {
      const result = await pricesApi.saveTimeline(modelId, body, upstreamId);
      client.setQueryData(["price-timeline", modelId, upstreamId ?? "global"], result);
      setSegments(result.segments.map(cloneSegment));
      setVersion(result.version);
      setSelected(
        result.current
          ? result.segments.findIndex((seg) => seg.valid_from === result.current?.valid_from)
          : null,
      );
      setDirty(false);
      setMappingDraft(undefined);
      setConfirmOpen(false);
      setConfirmLocked(false);
      setHistoryConfirmOpen(false);
      pendingHistory.current = false;
      if (result.version !== version) {
        setNotice("已排队重算");
      }
      window.setTimeout(() => setNotice(undefined), 4000);
      await client.invalidateQueries({ queryKey: ["price-ledgers"] });
      await onSaved();
    } catch (failure) {
      if (
        failure instanceof ApiError &&
        (failure.code === "price_profile_locked" || failure.code === "price_ledger_locked")
      ) {
        pendingHistory.current = pendingHistory.current || confirmHistory;
        setHistoryConfirmOpen(false);
        setConfirmLocked(true);
        setConfirmOpen(true);
      } else if (failure instanceof ApiError && failure.code === "price_history_immutable") {
        setError(undefined);
        setHistoryConfirmOpen(true);
      } else {
        setError(failure);
      }
    } finally {
      setPending(false);
    }
  }

  // Re-measure when the selection or the row count changes, even though the
  // body only reads refs: that is the whole point of the dependency.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure on selection change
  useLayoutEffect(() => {
    const editor = editorRef.current;
    const row = selectedRowRef.current;
    if (!editor || !row) {
      setArrowTop(null);
      return;
    }
    const update = () => {
      const rowBox = row.getBoundingClientRect();
      const editorBox = editor.getBoundingClientRect();
      setArrowTop(rowBox.top + rowBox.height / 2 - editorBox.top);
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [selected, segments.length]);

  const description =
    "每个价格只设置开始位置；结束由下一价格的开始决定，最后一个价格保持开放。时间轴属于共享价格台账，发布后为全部绑定模型排队重算。默认历史只读；开启“允许改写历史”后可拖动历史开始位置。";
  const content = (
    <>
      <div className="flex flex-col gap-5">
        {query.isPending && <p className="muted">正在读取时间轴…</p>}
        {query.isError && (
          <div className="flex flex-col gap-2">
            <FieldFailure error={query.error} />
            <Button variant="secondary" onClick={() => void query.refetch()}>
              重试
            </Button>
          </div>
        )}
        {!query.isPending && !query.isError && (
          <>
            {/* Lock is ledger metadata: it belongs above the timeline, not in a
                segment form. */}
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex flex-col gap-1">
                <span className="text-sm">台账锁定</span>
                <p className="muted text-xs">
                  作用于整个价格台账：全局与全部上游覆盖。锁定后，改价或应用报价都需要先解锁确认；解锁不会改动价格。
                </p>
              </div>
              <Switch
                checked={ledgerLocked ?? false}
                label="台账锁定"
                onChange={setLockConfirm}
                disabled={editDisabled || !ledgerId || ledgerLocked === undefined}
              />
            </div>
            {readOnly && (
              <p className="text-xs text-[var(--warning)]" role="status">
                只读预览：下方是模型已绑定台账的时间轴。保存模型元数据、绑定新台账后，该台账的时间轴才可编辑。
              </p>
            )}
            <TimelineStrip
              segments={segments}
              selected={selected}
              onSelect={setSelected}
              onMove={moveStart}
              onDragState={setDragging}
              onViewportChange={(start, end) => setViewport({ start, end })}
              allowHistory={historyMode}
              readOnly={readOnly}
              now={now}
              windowStart={windowStart}
              windowEnd={windowEnd}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="secondary" onClick={insertAtNow} disabled={editDisabled || dragging}>
                从现在插入新价格
              </Button>
              <Button variant="secondary" onClick={removeSelected} disabled={pending || !canRemove}>
                移除选中区段
              </Button>
              <Button variant="secondary" onClick={resetViewport} disabled={pending}>
                重置视图
              </Button>
              <div className="flex items-center gap-2">
                <Switch
                  checked={historyMode}
                  label="允许改写历史"
                  onChange={setHistoryMode}
                  disabled={editDisabled}
                />
                <span className="text-xs">允许改写历史</span>
              </div>
              <StatusBadge tone={query.data?.pricing_gap ? "warning" : "neutral"}>
                {query.data?.pricing_gap
                  ? "当前无生效价格"
                  : `当前版本 v${version} · 计价 v${query.data?.pricing_version ?? "?"}`}
              </StatusBadge>
              {query.data?.next_change && (
                <span className="muted text-xs">
                  下一次变更 {formatHour(query.data.next_change)}
                </span>
              )}
            </div>
            {historyMode && (
              <p className="text-xs text-[var(--warning)]">
                历史编辑已开启：保存会改写已发生区段，并强制重算绑定模型的网关历史费用。导入历史不参与。
              </p>
            )}
            {affectedModels && affectedModels.length > 0 && (
              <p className="muted text-xs">
                受影响模型：{affectedModels.join("、")}（发布时间轴后为它们排队重算）
              </p>
            )}
            <div className="grid items-start gap-6 border-b border-[var(--border)] pb-6 lg:grid-cols-[1fr_1.1fr] lg:gap-0">
              <section className="flex min-w-0 flex-col gap-2 lg:pr-6">
                <h3 className="font-medium">区段</h3>
                <div className="flex max-h-72 flex-col gap-2 overflow-auto">
                  {segments.map((seg, index) => {
                    const nextStart =
                      index + 1 < segments.length ? segments[index + 1].valid_from : null;
                    const explicitEnd = seg.valid_to;
                    return (
                      <button
                        type="button"
                        key={seg.uid}
                        ref={selected === index ? selectedRowRef : undefined}
                        className={`rounded-lg border p-2 text-left text-xs ${
                          selected === index ? "border-[var(--accent)]" : "border-[var(--border)]"
                        }`}
                        onClick={() => setSelected(index)}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span>自 {formatHour(seg.valid_from)} 起</span>
                          {isCurrentIndex(segments, index, now) && <StatusBadge>当前</StatusBadge>}
                        </div>
                        <div className="muted text-[11px]">
                          {explicitEnd &&
                          (nextStart === null || (ms(explicitEnd) ?? 0) < (ms(nextStart) ?? 0))
                            ? `结束于 ${formatHour(explicitEnd)}`
                            : nextStart
                              ? `下一价格 ${formatHour(nextStart)}`
                              : "持续开放"}
                        </div>
                        <div className="muted mt-1 flex flex-wrap gap-2">
                          <span>
                            入 <Money value={seg.input_usd_per_mtok} label="输入价格" />
                          </span>
                          <span>
                            出 <Money value={seg.output_usd_per_mtok} label="输出价格" />
                          </span>
                          {seg.price_revision_id && (
                            <code>{seg.price_revision_id.slice(0, 8)}</code>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </section>
              <section
                ref={editorRef}
                className="relative flex min-w-0 flex-col gap-2 lg:border-l lg:border-[var(--border)] lg:pl-6"
              >
                <h3 className="font-medium">选中区段</h3>
                {arrowTop !== null && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute hidden lg:block"
                    style={{ top: arrowTop - 7, left: -8.5 }}
                  >
                    {/* Break the rule between the two arm ends so the arrowhead
                        replaces that stretch: --<-- */}
                    <span className="absolute top-0 left-[9px] h-[14px] w-[3px] -translate-x-1/2 bg-[var(--card-bg)]" />
                    <svg
                      aria-hidden="true"
                      width="10"
                      height="14"
                      viewBox="0 0 10 14"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1"
                      strokeLinecap="butt"
                      strokeLinejoin="miter"
                      className="relative text-[var(--border)]"
                    >
                      <path d="M9 0 L0 7 L9 14" />
                    </svg>
                  </span>
                )}
                {!selectedSegment ? (
                  <p className="muted text-sm">
                    选择一个区段查看价格；历史区段在未开启“允许改写历史”时只读。
                  </p>
                ) : (
                  <div className="flex flex-col gap-3">
                    <div className="muted flex flex-wrap items-center gap-2 text-xs">
                      <span>
                        {selectedCurrent
                          ? "当前生效"
                          : selectedFuture
                            ? "未来生效"
                            : historyMode
                              ? "历史区段（允许改写）"
                              : "历史区段（只读）"}
                      </span>
                      {selectedSegment.price_revision_id && (
                        <code>{selectedSegment.price_revision_id}</code>
                      )}
                      {selectedSegment.source && (
                        <span>
                          来源{" "}
                          {sourceLabels[selectedSegment.source as keyof typeof sourceLabels] ??
                            selectedSegment.source}
                        </span>
                      )}
                    </div>
                    {!canEditBilling && (
                      <p className="muted text-xs">
                        当前区段已生效，其历史部分不可改写：先「从现在插入新价格」建立新区段，或开启「允许改写历史」后再编辑，价格源填入才会启用。
                      </p>
                    )}
                    <SourceFillControl
                      ledgerId={ledgerId}
                      modelId={modelId}
                      disabled={editDisabled || !canEditBilling}
                      fill={fill}
                      dirty={dirty}
                      onPick={applySource}
                    />
                    <Field label="开始" hint="结束位置由下一价格的开始决定">
                      <input
                        className="input rounded-xl"
                        type="datetime-local"
                        step={60}
                        value={localInput(selectedSegment.valid_from)}
                        disabled={pending || !canEditBilling}
                        onChange={(event) =>
                          updateSelected({ valid_from: fromLocalInput(event.target.value) })
                        }
                      />
                    </Field>
                    <div className="grid gap-3 sm:grid-cols-2">
                      {priceFields.map(([key, label]) => (
                        <Field key={key} label={label}>
                          <input
                            className="input rounded-xl"
                            type="number"
                            step="any"
                            min={0}
                            value={billingValue(selectedSegment, key) ?? ""}
                            placeholder="未配置"
                            disabled={pending || !canEditBilling}
                            onChange={(event) =>
                              updateSelected(
                                withBilling(
                                  selectedSegment,
                                  key,
                                  event.target.value === "" ? null : Number(event.target.value),
                                ),
                              )
                            }
                          />
                        </Field>
                      ))}
                    </div>
                    <FieldFailure error={lockError} />
                  </div>
                )}
              </section>
            </div>
            <div className="flex flex-col gap-3">
              <Field label="发布说明">
                <input
                  className="input rounded-xl"
                  value={reason}
                  maxLength={200}
                  disabled={readOnly}
                  onChange={(event) => setReason(event.target.value)}
                />
              </Field>
              <FieldFailure error={error} />
              {notice && <p className="text-xs text-[var(--success)]">{notice}</p>}
              <ActionGroup>
                {!readOnly && (
                  <Button
                    className="rounded-xl"
                    type="button"
                    disabled={pending || !dirty || segments.length === 0}
                    onClick={() => {
                      if (historyMode) setHistoryConfirmOpen(true);
                      else void save(false, false);
                    }}
                  >
                    {pending ? "保存中…" : "发布时间轴"}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  onClick={() => {
                    if (dirty) setReloadConfirmOpen(true);
                    else void reloadTimeline();
                  }}
                  disabled={pending}
                >
                  重新加载
                </Button>
                <RecalcModelButton modelId={modelId} disabled={editDisabled || dirty} />
              </ActionGroup>
            </div>
          </>
        )}
      </div>
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!pending) {
            setConfirmOpen(open);
            if (!open) {
              setConfirmLocked(false);
              pendingHistory.current = false;
            }
          }
        }}
        title="修改已锁定的价格区段？"
        description={`${affectedRange} 确认后会按当前时间轴保存；仅修改锁定状态时不会创建价格修订或重算。`}
        pending={pending}
        error={errorMessage(error)}
        confirmLabel={confirmLocked ? "确认修改锁定价格" : "确认"}
        onConfirm={() => {
          if (confirmLocked) void save(true, pendingHistory.current);
        }}
      />
      <ConfirmDialog
        open={historyConfirmOpen}
        onOpenChange={(open) => {
          if (!pending) {
            setHistoryConfirmOpen(open);
            setError(undefined);
            if (!open) pendingHistory.current = false;
          }
        }}
        title="改写历史价格？"
        description={`${affectedRange} 保存后会改写已发生区段并强制重算绑定模型来自网关的完整历史费用；导入历史不参与本地重算。`}
        pending={pending}
        error={errorMessage(error)}
        confirmLabel="确认改写历史"
        onConfirm={() => void save(confirmLocked, true)}
      />
      <ConfirmDialog
        open={reloadConfirmOpen}
        onOpenChange={(open) => {
          if (!pending) setReloadConfirmOpen(open);
        }}
        title="重新加载并放弃未发布草稿？"
        description="当前时间轴有未发布的区段修改；重新加载会丢弃这些修改并恢复服务端版本。"
        pending={pending}
        confirmLabel="放弃修改并重新加载"
        onConfirm={() => {
          setReloadConfirmOpen(false);
          void reloadTimeline();
        }}
      />
      <ConfirmDialog
        open={lockConfirm !== null}
        onOpenChange={(open) => {
          if (open || lockPending) return;
          setLockConfirm(null);
          setLockError(undefined);
        }}
        title={lockConfirm ? "锁定整个价格台账？" : "解锁整个价格台账？"}
        description={
          lockConfirm
            ? "锁定后自动价格同步会跳过该台账；修改时间轴或应用报价需要显式确认。历史价格与模型绑定不变。"
            : "解锁后自动价格同步可以再次更新该台账的作用域。历史价格与模型绑定不变。"
        }
        pending={lockPending}
        error={errorMessage(lockError)}
        confirmLabel={lockConfirm ? "锁定台账" : "解锁台账"}
        onConfirm={() => void applyLedgerLock()}
      />
    </>
  );
  if (inline) {
    return (
      <section className="surface-card">
        <div className="panel-heading">
          <div>
            <h2>价格时间轴</h2>
            <p className="muted">{description}</p>
          </div>
        </div>
        <div className="px-5 pb-5">{content}</div>
      </section>
    );
  }
  return (
    <Editor
      title={title}
      description={description}
      drawer
      dirty={dirty}
      pending={pending}
      onClose={onClose ?? (() => {})}
    >
      {content}
    </Editor>
  );
}

function RecalcModelButton({ modelId, disabled }: { modelId: string; disabled: boolean }) {
  const client = useQueryClient();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | undefined>();
  return (
    <div className="flex items-center gap-2">
      <Button
        variant="secondary"
        disabled={disabled || pending}
        onClick={() => {
          if (pending) return;
          setPending(true);
          setMessage(undefined);
          void pricesApi
            .recalc({ models: [modelId] })
            .then(async (batch) => {
              setMessage(`已排队重算 ${batch.id.slice(0, 8)}`);
              await client.invalidateQueries({ queryKey: queryKeys.recalcBatches });
            })
            .catch((failure: unknown) => setMessage(errorMessage(failure)))
            .finally(() => setPending(false));
        }}
      >
        {pending ? "排队中…" : "重算该模型历史"}
      </Button>
      {message && <span className="muted text-xs">{message}</span>}
    </div>
  );
}
