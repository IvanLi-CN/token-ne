import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type CSSProperties, useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { ColumnSettings } from "../../components/column-settings";
import { Button, PageTitle } from "../../components/primitives";
import { Select } from "../../components/select";
import { modelsApi } from "../../features/models/api";
import { ManagementTable } from "../../features/models/management-table";
import {
  applyTimeRange,
  RangeControl,
  rangeWindow,
  type TimeRange,
  timeRangeFromParams,
} from "../../features/overview/time-range";
import { displayNumber } from "../../features/overview/usage";
import {
  emptyRecordFilters,
  type RecordFilterState,
  readRecordFilters,
  recordFiltersKey,
  writeRecordFilters,
} from "../../features/records/filters";
import { RecordFilterBar } from "../../features/records/record-filter-bar";
import { type RequestFilters, requestsApi } from "../../features/requests/api";
import { useColumnPreference } from "../../features/requests/column-preference";
import { CorrectionDialog } from "../../features/requests/correction-dialog";
import { CorrectionHistory } from "../../features/requests/correction-history";
import { RequestDrawer } from "../../features/requests/detail-drawer";
import {
  recordColumnSettingsItems,
  resolveRecordColumns,
} from "../../features/requests/record-columns";
import { queryKeys } from "../../lib/query-client";

const defaultRange: TimeRange = { preset: "近 24 小时" };
const pageSizeOptions = [50, 100, 200, 500, 1000].map((size) => ({
  value: String(size),
  label: `${size} 条`,
}));

export default function RequestsPage({ embedded = false }: { embedded?: boolean }) {
  const client = useQueryClient();
  const [pageSize, setPageSize] = useState(50);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [correctionOpen, setCorrectionOpen] = useState(false);
  const columnPreference = useColumnPreference("requests");
  const trigger = useRef<HTMLButtonElement | null>(null);
  const listHeading = useRef<HTMLHeadingElement | null>(null);
  const previousSelected = useRef<string | null>(null);
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const selected = params.get("request") || null;
  const filters = readRecordFilters(params);
  const range = timeRangeFromParams(params, defaultRange);
  const setFilters = useCallback(
    (next: RecordFilterState) =>
      setParams((current) => writeRecordFilters(current, next), { replace: true }),
    [setParams],
  );
  const setRange = useCallback(
    (next: TimeRange) => setParams((current) => applyTimeRange(current, next), { replace: true }),
    [setParams],
  );
  const filterKey = recordFiltersKey(filters);
  const rangeKey = JSON.stringify(range);
  const filterSignature = `${filterKey}|${rangeKey}`;
  const [pageState, setPageState] = useState<{
    signature: string;
    cursors: (string | null)[];
  } | null>(null);
  // A signature change must render page one immediately; waiting for an effect
  // would fire a query with the new criteria and the previous page's cursor.
  const cursors = pageState?.signature === filterSignature ? pageState.cursors : [null];
  const previousFilterSignature = useRef(filterSignature);
  const criteria: Omit<RequestFilters, "from" | "to"> = {
    ...(filters.model.length > 0 && { model: filters.model }),
    ...(filters.resolved_model && { resolved_model: filters.resolved_model }),
    ...(filters.upstream.length > 0 && { upstream: filters.upstream }),
    ...(filters.downstream_key.length > 0 && { downstream_key: filters.downstream_key }),
    ...(filters.http_status.length > 0 && { status: filters.http_status }),
    ...(filters.outcome.length > 0 && { outcome: filters.outcome }),
    ...(filters.source && { source: filters.source }),
  };
  const cursor = cursors[cursors.length - 1];
  const models = useQuery({
    queryKey: queryKeys.models,
    queryFn: ({ signal }) => modelsApi.list(signal),
  });
  const list = useQuery({
    queryKey: queryKeys.requests({ range, ...criteria, cursor, limit: pageSize }),
    queryFn: ({ signal }) =>
      requestsApi.list({ ...rangeWindow(range), ...criteria }, cursor, signal, pageSize),
  });
  const rows = list.isSuccess ? list.data.data : [];
  const columns = resolveRecordColumns("requests", columnPreference.preference, (row) => (
    <Button
      variant="secondary"
      aria-label={`查看请求 ${row.request_id}`}
      onClick={(event) => {
        openRequest(row.request_id, event.currentTarget);
      }}
    >
      查看
    </Button>
  ));
  const modelsList = models.data ?? [];
  const success = rows.filter((row) => row.outcome === "success").length;
  const stats: Array<[label: string, value: number, color: string]> = [
    ["当前页请求", rows.length, "var(--series-1, var(--primary))"],
    ["成功", success, "var(--success)"],
    ["其他结果", rows.length - success, "var(--series-5, var(--primary))"],
  ];
  useEffect(() => {
    if (previousFilterSignature.current === filterSignature) return;
    previousFilterSignature.current = filterSignature;
    setPageState(null);
    setSelectedIds(new Set());
    setCorrectionOpen(false);
  }, [filterSignature]);
  function changePageSize(value: string) {
    setPageSize(Number(value));
    setPageState(null);
    setSelectedIds(new Set());
    setCorrectionOpen(false);
  }
  const restoreFocus = useCallback(() => {
    (trigger.current ?? listHeading.current)?.focus();
  }, []);
  function openRequest(requestId: string, button: HTMLButtonElement) {
    trigger.current = button;
    const next = new URLSearchParams(params);
    next.set("request", requestId);
    navigate({ search: next.toString() }, { state: { fromRequestList: true } });
  }
  function closeRequest() {
    const fromList =
      (location.state as { fromRequestList?: boolean } | null)?.fromRequestList === true;
    if (fromList) {
      navigate(-1);
      return;
    }
    const next = new URLSearchParams(params);
    next.delete("request");
    navigate({ search: next.toString() }, { replace: true });
  }
  function toggleSelected(key: string, next: boolean) {
    setSelectedIds((previous) => {
      const selected = new Set(previous);
      if (next) selected.add(key);
      else selected.delete(key);
      return selected;
    });
  }
  function togglePage(next: boolean) {
    setSelectedIds((previous) => {
      const selected = new Set(previous);
      for (const row of rows) {
        if (row.source !== "gateway") continue;
        if (next) selected.add(row.event_id);
        else selected.delete(row.event_id);
      }
      return selected;
    });
  }
  function invalidateCorrectionViews() {
    for (const key of [["requests"], ["overview"], ["stats"], ["usage"]]) {
      void client.invalidateQueries({ queryKey: key });
    }
  }
  function afterCorrection() {
    setSelectedIds(new Set());
    invalidateCorrectionViews();
  }
  useEffect(() => {
    if (previousSelected.current && !selected) {
      requestAnimationFrame(restoreFocus);
    }
    previousSelected.current = selected;
  }, [selected, restoreFocus]);

  return (
    <>
      {!embedded && <PageTitle title="请求" />}
      <section className="surface-card" aria-labelledby="request-summary">
        <div className="panel-heading">
          <div>
            <h2 id="request-summary">本页统计</h2>
            <p className="muted">随当前页与筛选条件变化。</p>
          </div>
        </div>
        <dl className="stats-strip stats-strip-tinted">
          {stats.map(([label, value, color]) => (
            <div key={label} style={{ "--stat-color": color } as CSSProperties}>
              <dt>{label}</dt>
              <dd className="tabular-nums">{list.isSuccess ? displayNumber(value) : "—"}</dd>
            </div>
          ))}
        </dl>
      </section>
      <section className="surface-card" aria-labelledby="request-list">
        <div className="panel-heading">
          <h2 id="request-list" ref={listHeading} tabIndex={-1}>
            请求记录
          </h2>
          <RangeControl range={range} onChange={setRange} />
        </div>
        <div className="space-y-4 px-4 pb-6 sm:px-6">
          <RecordFilterBar
            filters={filters}
            onFilters={setFilters}
            columnSettings={
              <ColumnSettings
                label="请求记录 列设置"
                items={recordColumnSettingsItems("requests", columnPreference.preference)}
                hidden={columnPreference.preference.hidden}
                onToggle={columnPreference.toggle}
                onReorder={columnPreference.reorder}
                onReset={columnPreference.reset}
              />
            }
          />
          <ManagementTable
            key={`${pageSize}:${cursor ?? "first"}:${rows[0]?.event_id ?? "empty"}`}
            caption={`请求列表 · 第 ${cursors.length} 页`}
            captionHidden
            rowLabel={(row) => `请求 ${row.request_id}`}
            dense
            stickyLastColumn
            selection={{
              selected: selectedIds,
              onToggle: toggleSelected,
              onTogglePage: togglePage,
              selectable: (row) => row.source === "gateway",
              rowLabel: (row) => `请求 ${row.request_id}`,
              selectAllLabel: "选择本页可更正的请求",
            }}
            virtualization={{ rowHeight: 52 }}
            paginationLeading={
              <div className="flex items-center gap-2 text-xs">
                <span>每页</span>
                <Select
                  label="每页数量"
                  value={String(pageSize)}
                  onValueChange={changePageSize}
                  options={pageSizeOptions}
                  className="w-28"
                />
              </div>
            }
            columns={columns}
            rows={rows}
            rowKey={(row) => row.event_id}
            loading={list.isPending}
            error={list.error?.message}
            onRetry={() => void list.refetch()}
            emptyTitle="当前筛选没有请求"
            emptyDescription="调整时间范围或筛选条件后重试。"
            emptyAction={
              <Button variant="secondary" onClick={() => setFilters(emptyRecordFilters)}>
                清除筛选
              </Button>
            }
            nextCursor={list.data?.next_cursor}
            onNext={(next) =>
              setPageState({ signature: filterSignature, cursors: [...cursors, next] })
            }
            onPrevious={
              cursors.length > 1
                ? () =>
                    setPageState({
                      signature: filterSignature,
                      cursors: cursors.slice(0, -1),
                    })
                : undefined
            }
          />
          {cursors.length > 1 && rows.length === 0 && (
            <Button
              variant="secondary"
              onClick={() =>
                setPageState({
                  signature: filterSignature,
                  cursors: cursors.slice(0, -1),
                })
              }
            >
              上一页
            </Button>
          )}
          <p className="muted text-xs">
            “—”表示列表未提供该字段。可打开详情查看用量、延迟和错误分类。
          </p>
        </div>
      </section>
      {selectedIds.size > 0 && (
        <section className="batch-action-bar" aria-label="批量操作">
          <span className="batch-action-count" aria-live="polite">
            已选 {selectedIds.size} 条
          </span>
          <Button disabled={selectedIds.size > 1000} onClick={() => setCorrectionOpen(true)}>
            更正模型归属
          </Button>
          <Button variant="secondary" onClick={() => setSelectedIds(new Set())}>
            清除选择
          </Button>
          {selectedIds.size > 1000 && (
            <span role="alert" className="field-error text-xs">
              单批最多 1000 条
            </span>
          )}
        </section>
      )}
      <CorrectionHistory onChanged={afterCorrection} />
      <CorrectionDialog
        open={correctionOpen}
        onOpenChange={setCorrectionOpen}
        eventIDs={[...selectedIds]}
        models={modelsList}
        onApplied={afterCorrection}
      />
      {selected && (
        <RequestDrawer id={selected} onClose={closeRequest} onRestoreFocus={restoreFocus} />
      )}
    </>
  );
}
