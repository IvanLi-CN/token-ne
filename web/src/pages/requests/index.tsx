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
import { Button, Input, PageTitle } from "../../components/primitives";
import { Select } from "../../components/select";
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

export default function RequestsPage() {
  const [range, setRange] = useState(defaultRange);
  const [filters, setFilters] = useState<RequestFilters>(() => rangeWindow(defaultRange));
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [modelFilter, setModelFilter] = useState("");
  const [upstreamFilter, setUpstreamFilter] = useState("");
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
    const form = new FormData(event.currentTarget);
    const model = String(form.get("model")).trim();
    const upstream = String(form.get("upstream")).trim().toLowerCase();
    const status = String(form.get("status")).trim();
    applyFilters(range, {
      ...(model && { model }),
      ...(upstream && { upstream }),
      ...(status && { status }),
    });
  }
  function resetFilters() {
    formRef.current?.reset();
    setModelFilter("");
    setUpstreamFilter("");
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
              setModelFilter("");
              setUpstreamFilter("");
              applyFilters(range, {});
            }}
          >
            <div className="grid min-w-0 gap-1 text-xs">
              <span>模型</span>
              <Select
                id="request-model"
                name="model"
                label="模型"
                value={modelFilter}
                placeholder="全部模型"
                options={[
                  { value: "", label: "全部模型" },
                  ...(models.data ?? []).map((model) => ({
                    value: model.model_id,
                    label: model.model_id,
                  })),
                ]}
                onValueChange={setModelFilter}
              />
            </div>
            <div className="grid min-w-0 gap-1 text-xs">
              <span>上游</span>
              <Select
                name="upstream"
                label="上游"
                value={upstreamFilter}
                placeholder="全部上游"
                options={[
                  { value: "", label: "全部上游" },
                  ...(upstreams.data ?? []).map((upstream) => ({
                    value: upstream.id,
                    label: upstream.name,
                  })),
                ]}
                onValueChange={setUpstreamFilter}
              />
            </div>
            <label className="grid w-28 gap-1 text-xs" htmlFor="request-status">
              HTTP 状态
              <Input
                id="request-status"
                name="status"
                type="number"
                min={100}
                max={599}
                placeholder="全部"
              />
            </label>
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
