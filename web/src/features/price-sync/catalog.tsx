import * as Popover from "@radix-ui/react-popover";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { FieldFailure } from "../../components/field-errors";
import { Alert, Button, EmptyState, ErrorState, Input, Spinner } from "../../components/primitives";
import { Select } from "../../components/select";
import { Tooltip } from "../../components/tooltip";
import {
  type Feature,
  type PriceSourceInstall,
  priceSourceCatalogApi,
  pricesApi,
  type SourceModel,
} from "../../lib/api";
import { features as featureKeys } from "../../lib/features";
import { formatTime } from "../../lib/format";
import { queryKeys } from "../../lib/query-client";
import { FeatureError, FeatureSwitch, useFeatures } from "../features/feature-switch";
import { errorMessage } from "../models/management";
import { CatalogRow } from "./catalog-row";
import { PriceSnapshotDrawer } from "./snapshot-drawer";

type RefreshFeedback = {
  tone: "pending" | "success" | "error";
  title: string;
  detail: string;
};

function PriceSourceHeader({
  feature,
  autoRefresh,
  subtitle,
  action,
}: {
  feature?: Feature;
  autoRefresh?: Feature;
  subtitle?: string;
  action?: ReactNode;
}) {
  return (
    <div className="panel-heading">
      <div>
        <h2 id="price-source-heading">价格源</h2>
        {subtitle && <p className="muted">{subtitle}</p>}
      </div>
      {feature && (
        <div className="price-source-controls flex flex-wrap items-center justify-end gap-3">
          {action}
          {autoRefresh && (
            <div className="flex items-center gap-2">
              <span className="muted text-xs">自动更新</span>
              <FeatureSwitch feature={autoRefresh} />
            </div>
          )}
          <div className="flex items-center gap-2">
            <span className="muted text-xs">价格同步</span>
            <FeatureSwitch feature={feature} />
          </div>
        </div>
      )}
    </div>
  );
}

function PriceSourceCard({ feature, autoRefresh }: { feature: Feature; autoRefresh?: Feature }) {
  const client = useQueryClient();
  const sources = useQuery({
    queryKey: queryKeys.priceSources,
    queryFn: ({ signal }) => pricesApi.sources(signal),
  });
  const snapshot = useQuery({
    queryKey: queryKeys.priceSnapshotState,
    queryFn: ({ signal }) => pricesApi.snapshotState(signal),
  });
  const [sourceId, setSourceId] = useState("builtin");
  const [q, setQ] = useState("");
  const [vendor, setVendor] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Record<string, boolean>>({});
  const drag = useRef<{ next: boolean; ids: string[] } | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [installError, setInstallError] = useState<unknown>();
  const [result, setResult] = useState<PriceSourceInstall>();
  const [refreshing, setRefreshing] = useState(false);
  const [feedback, setFeedback] = useState<RefreshFeedback>();
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [dismissError, setDismissError] = useState<unknown>();
  const [openSnapshotId, setOpenSnapshotId] = useState<string>();
  const [dismissing, setDismissing] = useState(false);
  const remindersEnabled = autoRefresh?.enabled === true;

  useEffect(() => {
    if (sources.data?.length && !sources.data.some((source) => source.id === sourceId)) {
      setSourceId(sources.data[0].id);
    }
  }, [sources.data, sourceId]);

  const catalog = useQuery({
    queryKey: queryKeys.priceSourceCatalog(sourceId, q, vendor),
    queryFn: ({ signal }) => priceSourceCatalogApi.list(sourceId, { q, vendor }, signal),
    enabled: sources.data?.some((source) => source.id === sourceId) ?? false,
  });

  const rows = catalog.data?.data ?? [];
  const bySourceID = useMemo(() => new Map(rows.map((row) => [row.source_model_id, row])), [rows]);
  const switchState = (row: SourceModel) =>
    preview[row.source_model_id] ?? (row.synced && row.installed);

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

  async function refreshSnapshot() {
    if (refreshing) return;
    setRefreshing(true);
    setDismissError(undefined);
    setFeedback({
      tone: "pending",
      title: "正在更新数据源",
      detail: "正在从 models.dev 获取最新价格快照…",
    });
    setFeedbackOpen(true);
    try {
      const state = await pricesApi.refreshSnapshot();
      if (state.snapshot && state.candidate_count > 0) {
        setFeedback({
          tone: "success",
          title: "发现价格更新",
          detail: `检测到 ${state.candidate_count} 个模型有价格变化，已打开确认抽屉。`,
        });
        setFeedbackOpen(false);
        setOpenSnapshotId(state.snapshot.id);
      } else if (state.changed) {
        setFeedback({
          tone: "success",
          title: "快照已更新",
          detail: "没有需要批准的价格变化。",
        });
      } else {
        setFeedback({
          tone: "success",
          title: "已是最新",
          detail: "没有需要批准的价格变化。",
        });
      }
      await client.invalidateQueries({ queryKey: queryKeys.priceSnapshotState });
    } catch (failure) {
      setFeedback({
        tone: "error",
        title: "更新失败",
        detail: errorMessage(failure) ?? "远程价格源暂时不可用。",
      });
    } finally {
      setRefreshing(false);
    }
  }

  async function dismissSnapshot() {
    const current = snapshot.data?.snapshot;
    if (!current || dismissing) return;
    setDismissing(true);
    setDismissError(undefined);
    try {
      await pricesApi.dismissSnapshot(current.id);
      await client.invalidateQueries({ queryKey: queryKeys.priceSnapshotState });
    } catch (failure) {
      setDismissError(failure);
    } finally {
      setDismissing(false);
    }
  }

  const created = result?.data.filter((row) => row.outcome === "created").length ?? 0;
  const existed = result?.data.filter((row) => row.outcome === "exists").length ?? 0;
  const conflicts = result?.data.filter((row) => row.outcome === "conflict") ?? [];
  const catalogText = catalog.data
    ? `内置目录 ${catalog.data.data.length} 个模型`
    : "正在加载内置目录";
  const snapshotText = snapshot.data?.snapshot
    ? `远程快照 ${formatTime(snapshot.data.snapshot.fetched_at)} · 保留 ${snapshot.data.retained}/3 版 · 候选 ${snapshot.data.candidate_count}`
    : "尚未抓取远程快照";
  const subtitle = `${catalogText} · ${snapshotText}`;

  return (
    <section className="surface-card" aria-labelledby="price-source-heading">
      <PriceSourceHeader
        feature={feature}
        autoRefresh={autoRefresh}
        subtitle={subtitle}
        action={
          <Popover.Root open={feedbackOpen} onOpenChange={setFeedbackOpen}>
            <Popover.Anchor asChild>
              <Button
                aria-busy={refreshing}
                onClick={() => {
                  if (refreshing) setFeedbackOpen(true);
                  else void refreshSnapshot();
                }}
              >
                {refreshing && <span className="spinner" aria-hidden="true" />}
                {refreshing ? "更新中…" : "更新数据源"}
              </Button>
            </Popover.Anchor>
            <Popover.Portal>
              <Popover.Content
                className="price-update-popover"
                aria-label="价格源更新状态"
                side="top"
                align="end"
                sideOffset={8}
                collisionPadding={8}
                onOpenAutoFocus={(event) => event.preventDefault()}
              >
                {feedback && (
                  <>
                    <div className={`price-update-status is-${feedback.tone}`}>
                      <span className="price-update-status-dot" aria-hidden="true" />
                      <strong>{feedback.title}</strong>
                    </div>
                    <p>{feedback.detail}</p>
                  </>
                )}
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
        }
      />
      {remindersEnabled && snapshot.data?.reminder && snapshot.data.snapshot && (
        <div className="mx-5 mb-4">
          <Alert
            title="价格更新待批准"
            tone="warning"
            actions={
              <>
                <Button
                  variant="secondary"
                  onClick={() => setOpenSnapshotId(snapshot.data.snapshot?.id)}
                >
                  查看并批准
                </Button>
                <Button
                  variant="secondary"
                  disabled={dismissing}
                  onClick={() => void dismissSnapshot()}
                >
                  忽略
                </Button>
              </>
            }
          >
            检测到 {snapshot.data.candidate_count} 个模型有价格更新；更新只会在你确认后写入。
          </Alert>
        </div>
      )}
      {snapshot.isError && (
        <p role="alert" className="field-error px-5 pb-3">
          {errorMessage(snapshot.error) ?? "远程快照状态加载失败"}
        </p>
      )}
      <FieldFailure error={dismissError} />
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
                options={(sources.data ?? []).map((item) => ({
                  value: item.id,
                  label: item.name,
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
                  ...(catalog.data?.vendors ?? []).map((name) => ({
                    value: name,
                    label: name,
                  })),
                ]}
              />
            </div>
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
        <EmptyState title="没有匹配的模型">调整搜索词或供应商后重试。</EmptyState>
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
      {openSnapshotId && (
        <PriceSnapshotDrawer
          key={openSnapshotId}
          snapshotId={openSnapshotId}
          onClose={() => setOpenSnapshotId(undefined)}
          onApplied={async () => {
            await Promise.all([
              client.invalidateQueries({ queryKey: queryKeys.priceSnapshotState }),
              client.invalidateQueries({ queryKey: ["price-source-catalog"] }),
            ]);
          }}
        />
      )}
    </section>
  );
}

export function PriceSourceCatalogSection() {
  const featureQuery = useFeatures();
  const feature = featureQuery.data?.find((item) => item.key === featureKeys.priceSync);
  const autoRefresh = featureQuery.data?.find((item) => item.key === featureKeys.priceAutoRefresh);

  if (featureQuery.isPending) {
    return (
      <section className="surface-card" aria-labelledby="price-source-heading">
        <PriceSourceHeader subtitle="正在加载价格同步设置。" />
        <Spinner label="正在加载价格同步设置" />
      </section>
    );
  }
  if (featureQuery.isError) {
    return (
      <section className="surface-card" aria-labelledby="price-source-heading">
        <PriceSourceHeader />
        <FeatureError error={featureQuery.error} onRetry={() => void featureQuery.refetch()} />
      </section>
    );
  }
  if (!feature) {
    return (
      <section className="surface-card" aria-labelledby="price-source-heading">
        <PriceSourceHeader />
        <EmptyState title="价格同步不可用">部署没有注册 prices.sync 功能。</EmptyState>
      </section>
    );
  }
  if (!feature.enabled) {
    return (
      <section className="surface-card" aria-labelledby="price-source-heading">
        <PriceSourceHeader
          feature={feature}
          autoRefresh={autoRefresh}
          action={<Button disabled>更新数据源</Button>}
        />
        <p className="muted px-5 pb-5 text-sm">
          价格同步已关闭；手动维护全局与上游价格档案仍然可用，已有同步标记、报价批次和价格修订保留。
          自动更新价格源在价格同步关闭时不会运行。
        </p>
      </section>
    );
  }
  return <PriceSourceCard feature={feature} autoRefresh={autoRefresh} />;
}
