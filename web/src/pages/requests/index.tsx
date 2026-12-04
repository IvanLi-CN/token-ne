import { useQuery } from "@tanstack/react-query";
import {
  type CSSProperties,
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { MultiSelect } from "../../components/multi-select";
import { Button, PageTitle } from "../../components/primitives";
import { modelsApi } from "../../features/models/api";
import { ManagementTable } from "../../features/models/management-table";
import { RangeControl, rangeWindow, type TimeRange } from "../../features/overview/time-range";
import { displayNumber } from "../../features/overview/usage";
import { type RequestFilters, requestsApi } from "../../features/requests/api";
import { RequestDrawer } from "../../features/requests/detail-drawer";
import { requestColumns } from "../../features/requests/presentation";
import { upstreamsApi } from "../../features/upstreams/api";
import { queryKeys } from "../../lib/query-client";

const defaultRange: TimeRange = { preset: "近 24 小时" };
type Criteria = Omit<RequestFilters, "from" | "to">;

const statusOptions = [
  { value: "200", note: "OK" },
  { value: "201", note: "Created" },
  { value: "204", note: "No Content" },
  { value: "400", note: "Bad Request" },
  { value: "401", note: "Unauthorized" },
  { value: "403", note: "Forbidden" },
  { value: "404", note: "Not Found" },
  { value: "406", note: "Not Acceptable" },
  { value: "408", note: "Request Timeout" },
  { value: "409", note: "Conflict" },
  { value: "410", note: "Gone" },
  { value: "413", note: "Payload Too Large" },
  { value: "422", note: "Unprocessable Entity" },
  { value: "429", note: "Too Many Requests" },
  { value: "500", note: "Internal Server Error" },
  { value: "502", note: "Bad Gateway" },
  { value: "503", note: "Service Unavailable" },
  { value: "504", note: "Gateway Timeout" },
];

function toggleSelection(values: string[], value: string) {
  return values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
}

export default function RequestsPage() {
  const [range, setRange] = useState(defaultRange);
  const [filters, setFilters] = useState<RequestFilters>(() => rangeWindow(defaultRange));
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [modelFilter, setModelFilter] = useState<string[]>([]);
  const [upstreamFilter, setUpstreamFilter] = useState<string[]>([]);
  const [statusFilter, setStatusFilter] = useState<string[]>([]);
  const [modelQuery, setModelQuery] = useState("");
  const [upstreamQuery, setUpstreamQuery] = useState("");
  const [statusQuery, setStatusQuery] = useState("");
  const trigger = useRef<HTMLButtonElement | null>(null);
  const listHeading = useRef<HTMLHeadingElement | null>(null);
  const previousSelected = useRef<string | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const selected = params.get("request") || null;
  const cursor = cursors[cursors.length - 1];
  const upstreams = useQuery({
    queryKey: queryKeys.upstreams,
    queryFn: ({ signal }) => upstreamsApi.list(signal),
  });
  const models = useQuery({
    queryKey: queryKeys.models,
    queryFn: ({ signal }) => modelsApi.list(signal),
  });
  const list = useQuery({
    queryKey: queryKeys.requests({ ...filters, cursor }),
    queryFn: ({ signal }) => requestsApi.list(filters, cursor, signal),
  });
  const rows = list.isSuccess ? list.data.data : [];
  const success = rows.filter((row) => row.outcome === "success").length;
  const stats: Array<[label: string, value: number, color: string]> = [
    ["当前页请求", rows.length, "var(--series-1, var(--primary))"],
    ["成功", success, "var(--success)"],
    ["其他结果", rows.length - success, "var(--series-5, var(--primary))"],
  ];
  function applyFilters(nextRange: TimeRange, criteria: Criteria) {
    setFilters({ ...rangeWindow(nextRange), ...criteria });
    setCursors([null]);
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    applyFilters(range, {
      ...(modelFilter.length > 0 && { model: modelFilter }),
      ...(upstreamFilter.length > 0 && {
        upstream: upstreamFilter.map((id) => id.toLowerCase()),
      }),
      ...(statusFilter.length > 0 && { status: statusFilter }),
    });
  }
  function resetFilters() {
    formRef.current?.reset();
    setModelFilter([]);
    setUpstreamFilter([]);
    setStatusFilter([]);
    setModelQuery("");
    setUpstreamQuery("");
    setStatusQuery("");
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
  useEffect(() => {
    if (previousSelected.current && !selected) {
      requestAnimationFrame(restoreFocus);
    }
    previousSelected.current = selected;
  }, [selected, restoreFocus]);

  return (
    <>
      <PageTitle title="请求" />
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
          <RangeControl
            range={range}
            onChange={(value) => {
              setRange(value);
              const { from: _from, to: _to, ...criteria } = filters;
              applyFilters(value, criteria);
            }}
          />
        </div>
        <div className="space-y-4 px-4 pb-6 sm:px-6">
          <form
            ref={formRef}
            className="flex flex-wrap items-end gap-3 border-b border-[var(--border-quiet)] pb-4"
            onSubmit={submit}
            onReset={() => {
              setModelFilter([]);
              setUpstreamFilter([]);
              setStatusFilter([]);
              setModelQuery("");
              setUpstreamQuery("");
              setStatusQuery("");
              applyFilters(range, {});
            }}
          >
            <div className="grid min-w-0 gap-1 text-xs">
              <span>模型</span>
              <MultiSelect
                label="模型"
                contentClassName="request-filter-menu"
                options={(models.data ?? []).map((model) => ({ value: model.model_id }))}
                selected={modelFilter}
                onToggle={(value) => setModelFilter((current) => toggleSelection(current, value))}
                query={modelQuery}
                onQueryChange={setModelQuery}
                placeholder="全部模型"
                searchPlaceholder="搜索模型"
                emptyText="没有匹配的模型"
              />
            </div>
            <div className="grid min-w-0 gap-1 text-xs">
              <span>上游</span>
              <MultiSelect
                label="上游"
                contentClassName="request-filter-menu"
                options={(upstreams.data ?? []).map((upstream) => ({
                  value: upstream.id,
                  label: upstream.name,
                }))}
                selected={upstreamFilter}
                onToggle={(value) =>
                  setUpstreamFilter((current) => toggleSelection(current, value))
                }
                query={upstreamQuery}
                onQueryChange={setUpstreamQuery}
                placeholder="全部上游"
                searchPlaceholder="搜索上游"
                emptyText="没有匹配的上游"
              />
            </div>
            <div className="grid min-w-0 gap-1 text-xs">
              <span>HTTP 状态</span>
              <MultiSelect
                label="HTTP 状态"
                contentClassName="request-filter-menu"
                options={statusOptions}
                selected={statusFilter}
                onToggle={(value) => setStatusFilter((current) => toggleSelection(current, value))}
                query={statusQuery}
                onQueryChange={setStatusQuery}
                placeholder="全部状态"
                searchPlaceholder="搜索状态码"
                emptyText="没有匹配的状态码"
              />
            </div>
            <Button type="submit">应用筛选</Button>
            <Button type="reset" variant="secondary">
              清空筛选
            </Button>
          </form>
          <ManagementTable
            caption={`请求列表 · 第 ${cursors.length} 页`}
            rowLabel={(row) => `请求 ${row.request_id}`}
            dense
            stickyLastColumn
            columns={[
              ...requestColumns,
              {
                key: "detail",
                header: "详情",
                cell: (row) => (
                  <Button
                    variant="secondary"
                    aria-label={`查看请求 ${row.request_id}`}
                    onClick={(event) => {
                      openRequest(row.request_id, event.currentTarget);
                    }}
                  >
                    查看
                  </Button>
                ),
              },
            ]}
            rows={rows}
            rowKey={(row) => row.event_id}
            loading={list.isPending}
            error={list.error?.message}
            onRetry={() => void list.refetch()}
            emptyTitle="当前筛选没有请求"
            emptyDescription="调整时间范围或筛选条件后重试。"
            emptyAction={
              <Button variant="secondary" onClick={resetFilters}>
                清除筛选
              </Button>
            }
            nextCursor={list.data?.next_cursor}
            onNext={(next) => setCursors((pages) => [...pages, next])}
            onPrevious={
              cursors.length > 1 ? () => setCursors((pages) => pages.slice(0, -1)) : undefined
            }
          />
          {cursors.length > 1 && rows.length === 0 && (
            <Button variant="secondary" onClick={() => setCursors((pages) => pages.slice(0, -1))}>
              上一页
            </Button>
          )}
          <p className="muted text-xs">
            “—”表示列表未提供该字段。可打开详情查看用量、延迟和错误分类。
          </p>
        </div>
      </section>
      {selected && (
        <RequestDrawer id={selected} onClose={closeRequest} onRestoreFocus={restoreFocus} />
      )}
    </>
  );
}
