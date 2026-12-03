import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { FieldFailure } from "../../components/field-errors";
import { Button, EmptyState, ErrorState, Input, Spinner } from "../../components/primitives";
import { Select } from "../../components/select";
import { Tooltip } from "../../components/tooltip";
import {
  type PriceSourceInstall,
  priceSourceCatalogApi,
  pricesApi,
  type SourceModel,
} from "../../lib/api";
import { formatTime } from "../../lib/format";
import { queryKeys } from "../../lib/query-client";
import { errorMessage } from "../models/management";
import { CatalogRow } from "./catalog-row";

type SortField = "name" | "released" | "deprecated";

const sortLabels: Record<SortField, string> = {
  name: "模型名",
  released: "发布时间",
  deprecated: "废弃时间",
};

export function PriceSourceCatalogSection() {
  const client = useQueryClient();
  const sources = useQuery({
    queryKey: queryKeys.priceSources,
    queryFn: ({ signal }) => pricesApi.sources(signal),
  });
  const [sourceId, setSourceId] = useState("builtin");
  const [q, setQ] = useState("");
  const [vendor, setVendor] = useState("");
  const [sort, setSort] = useState<SortField>("released");
  const [order, setOrder] = useState<"asc" | "desc">("desc");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Record<string, boolean>>({});
  const drag = useRef<{ next: boolean; ids: string[] } | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [installError, setInstallError] = useState<unknown>();
  const [result, setResult] = useState<PriceSourceInstall>();

  useEffect(() => {
    if (sources.data?.length && !sources.data.some((source) => source.id === sourceId)) {
      setSourceId(sources.data[0].id);
    }
  }, [sources.data, sourceId]);

  const catalog = useQuery({
    queryKey: queryKeys.priceSourceCatalog(sourceId, q, vendor, sort, order),
    queryFn: ({ signal }) =>
      priceSourceCatalogApi.list(sourceId, { q, vendor, sort, order }, signal),
    enabled: sources.data?.some((source) => source.id === sourceId) ?? false,
  });

  const rows = catalog.data?.data ?? [];
  const bySourceID = useMemo(() => new Map(rows.map((row) => [row.source_model_id, row])), [rows]);
  const isOn = (row: SourceModel) => row.synced && row.installed;
  const switchState = (row: SourceModel) => preview[row.source_model_id] ?? isOn(row);

  async function apply(next: boolean, ids: string[]) {
    const targets = ids
      .map((id) => bySourceID.get(id))
      .filter((row): row is SourceModel => row !== undefined);
    if (!targets.length || busy) return;
    setBusy(true);
    setInstallError(undefined);
    if (next) setResult(undefined);
    try {
      if (next) {
        const response = await priceSourceCatalogApi.install(
          sourceId,
          targets.map((row) => row.source_model_id),
        );
        setResult(response);
      } else {
        await priceSourceCatalogApi.clearSync(
          sourceId,
          targets.map((row) => row.source_model_id),
        );
      }
      await Promise.all([
        client.invalidateQueries({ queryKey: ["price-source-catalog"] }),
        client.invalidateQueries({ queryKey: queryKeys.models }),
      ]);
    } catch (failure) {
      setInstallError(failure);
    } finally {
      setBusy(false);
      setPreview({});
      drag.current = null;
    }
  }

  function request(next: boolean, ids: string[]) {
    if (!ids.length || busy) return;
    void apply(next, ids);
  }

  function finishDrag() {
    window.removeEventListener("pointercancel", cancelDrag);
    const pending = drag.current;
    drag.current = null;
    if (!pending) return;
    setPreview({});
    request(pending.next, pending.ids);
  }

  function cancelDrag() {
    window.removeEventListener("pointerup", finishDrag);
    drag.current = null;
    setPreview({});
  }

  function startDrag(row: SourceModel) {
    if (busy) return;
    const next = !switchState(row);
    drag.current = { next, ids: [row.source_model_id] };
    setPreview((value) => ({ ...value, [row.source_model_id]: next }));
    window.addEventListener("pointerup", finishDrag, { once: true });
    window.addEventListener("pointercancel", cancelDrag, { once: true });
  }

  function extendDrag(row: SourceModel) {
    const pending = drag.current;
    if (!pending || pending.ids.includes(row.source_model_id)) return;
    if (switchState(row) === pending.next) return;
    pending.ids.push(row.source_model_id);
    setPreview((value) => ({ ...value, [row.source_model_id]: pending.next }));
  }

  const created = result?.data.filter((row) => row.outcome === "created").length ?? 0;
  const existed = result?.data.filter((row) => row.outcome === "exists").length ?? 0;
  const conflicts = result?.data.filter((row) => row.outcome === "conflict") ?? [];

  return (
    <>
      <section className="surface-card">
        <div className="panel-heading">
          <div>
            <h2>价格源</h2>
            <p className="muted">
              {catalog.data
                ? `快照时间 ${formatTime(catalog.data.fetched_at)}；共 ${catalog.data.data.length} 个模型。`
                : "获取受控价格源的模型清单。"}
            </p>
          </div>
        </div>
        <div className="price-filter-panel">
          <Button
            variant="secondary"
            className="price-filter-toggle"
            aria-expanded={filtersOpen}
            aria-controls="price-filters"
            onClick={() => setFiltersOpen((value) => !value)}
          >
            {filtersOpen ? "收起筛选" : "筛选与批量操作"}
          </Button>
          <div id="price-filters" className={`price-filter-body${filtersOpen ? " is-open" : ""}`}>
            <div className="price-controls">
              <div className="grid gap-1 text-sm">
                <span className="muted">来源</span>
                <Select
                  label="价格源"
                  value={sourceId}
                  onValueChange={setSourceId}
                  options={(sources.data ?? []).map((source) => ({
                    value: source.id,
                    label: source.name,
                  }))}
                />
              </div>
              <div className="grid min-w-64 gap-1 text-sm">
                <span className="muted">搜索模型名 / ID</span>
                <Input
                  aria-label="搜索模型"
                  placeholder="例如 gpt-4o 或 openai/"
                  value={q}
                  onChange={(event) => setQ(event.target.value)}
                />
              </div>
              <div className="grid gap-1 text-sm">
                <span className="muted">供应商</span>
                <Select
                  label="供应商"
                  value={vendor}
                  onValueChange={setVendor}
                  options={[
                    { value: "", label: "全部供应商" },
                    ...(catalog.data?.vendors ?? []).map((name) => ({ value: name, label: name })),
                  ]}
                />
              </div>
              <div className="grid gap-1 text-sm">
                <span className="muted">排序</span>
                <Select
                  label="排序字段"
                  value={sort}
                  onValueChange={(next) => setSort(next as SortField)}
                  options={(Object.keys(sortLabels) as SortField[]).map((field) => ({
                    value: field,
                    label: sortLabels[field],
                  }))}
                />
              </div>
              <Button
                variant="secondary"
                aria-label="切换排序方向"
                onClick={() => setOrder(order === "asc" ? "desc" : "asc")}
              >
                {order === "asc" ? "升序 ↑" : "降序 ↓"}
              </Button>
            </div>
          </div>
          <FieldFailure error={installError} />
          {result && (
            <div role="status" className="rounded-xl border border-[var(--border)] p-3 text-sm">
              已创建 {created} 个，已存在 {existed} 个
              {conflicts.length ? `，跳过 ${conflicts.length} 个` : ""}。新建的模型默认不启用，
              价格取快照值。
              {conflicts.length > 0 && (
                <ul className="mt-2 list-disc pl-5">
                  {conflicts.map((row) => (
                    <li key={row.source_model_id}>
                      <Tooltip content={row.source_model_id}>
                        <code>{row.source_model_id}</code>
                      </Tooltip>
                      ：{row.reason ?? "当前数据集里没有这一行"}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </section>

      <section className="surface-card">
        <p className="price-legend">
          {`金额单位 USD / 100 万 tokens；“`}
          <span className="price-legend-mark">—</span>
          {`”表示来源未提供该维度。阶梯价在 prompt 达到阈值时整份替换基础价。`}
        </p>
        {sources.isError ? (
          <ErrorState
            message={errorMessage(sources.error) ?? "加载价格源失败"}
            onRetry={() => void sources.refetch()}
          />
        ) : sources.isSuccess && sources.data.length === 0 ? (
          <EmptyState title="没有可用的价格源">
            部署未提供受控价格源；上游价格仍可手工维护。
          </EmptyState>
        ) : catalog.isPending ? (
          <Spinner label="正在加载价格源模型" />
        ) : catalog.isError ? (
          <ErrorState
            message={errorMessage(catalog.error) ?? "加载价格源模型失败"}
            onRetry={() => void catalog.refetch()}
          />
        ) : rows.length === 0 ? (
          <EmptyState title="没有匹配的模型">调整搜索词、供应商或排序条件后重试。</EmptyState>
        ) : (
          <ul className="price-list" aria-label="价格源模型">
            {rows.map((row) => (
              <CatalogRow
                key={row.source_model_id}
                row={row}
                checked={switchState(row)}
                busy={busy}
                onStart={() => startDrag(row)}
                onExtend={() => extendDrag(row)}
                onToggle={() => request(!switchState(row), [row.source_model_id])}
              />
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
