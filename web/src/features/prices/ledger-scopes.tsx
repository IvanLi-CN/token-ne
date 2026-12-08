import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { DataTable } from "../../components/data-table";
import { Money } from "../../components/price";
import { StatusBadge } from "../../components/primitives";
import { type Ledger, type LedgerScopeSummary, priceLedgersApi } from "../../lib/api";
import { formatTime } from "../../lib/format";
import type { Model } from "../models/api";
import { errorMessage } from "../models/management";
import type { Upstream } from "../upstreams/api";
import { RecalcPanel } from "./recalc";
import { PriceTimelineDrawer } from "./timeline";

type ScopeRow = {
  ledger: Ledger;
  scope: LedgerScopeSummary;
  /** Only the first row of a ledger group carries ledger-level facts. */
  first: boolean;
  boundModelId?: string;
};

function emptyGlobal(ledger: Ledger): LedgerScopeSummary {
  return {
    upstream_id: null,
    scope: "global",
    current: null,
    price_revision_id: null,
    locked: ledger.locked,
    source_id: null,
    source_model_id: null,
    updated_at: null,
  };
}

/**
 * One row per `(ledger, scope)`. Lock and `pricing_version` are ledger-level and
 * appear once in the group's title cell. The global scope is edited on the model
 * edit page; upstream overrides open the same drawer here.
 */
export function PriceLedgerScopesSection({
  models,
  upstreams,
  loading,
  error,
  onRetry,
}: {
  models: Model[] | undefined;
  upstreams: Upstream[] | undefined;
  loading: boolean;
  error: string | undefined;
  onRetry: () => void;
}) {
  const client = useQueryClient();
  const [editing, setEditing] = useState<ScopeRow | null>(null);
  const ledgers = useQuery({
    queryKey: ["price-ledgers", "list"],
    queryFn: ({ signal }) => priceLedgersApi.list(signal),
  });
  const list = ledgers.data ?? [];
  const details = useQueries({
    queries: list.map((ledger) => ({
      queryKey: ["price-ledgers", "detail", ledger.ledger_id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        priceLedgersApi.get(ledger.ledger_id, signal),
      // The list already carries the global scope; only ledgers with overrides
      // need their scope list fetched.
      enabled: ledger.scope_count > 1,
    })),
  });
  const rows: ScopeRow[] = list.flatMap((ledger, index) => {
    const detail = details[index]?.data;
    const scopes: LedgerScopeSummary[] = [];
    const global = detail?.ledger.global_scope ?? ledger.global_scope;
    if (global) scopes.push(global);
    for (const scope of detail?.scopes ?? []) {
      if (scope.upstream_id) scopes.push(scope);
    }
    if (scopes.length === 0) scopes.push(emptyGlobal(ledger));
    const boundModelId = models?.find(
      (model) => model.price_ledger_id === ledger.ledger_id,
    )?.model_id;
    return scopes.map((scope, scopeIndex) => ({
      ledger,
      scope,
      first: scopeIndex === 0,
      boundModelId,
    }));
  });
  const detailError = details.find((detail) => detail.isError);
  const failure =
    error ??
    errorMessage(ledgers.error) ??
    (detailError ? errorMessage(detailError.error) : undefined);
  const retry = () => {
    onRetry();
    void ledgers.refetch();
    for (const detail of details) {
      if (detail.isError) void detail.refetch();
    }
  };
  const upstreamName = (id: string | null) =>
    id ? (upstreams?.find((upstream) => upstream.id === id)?.name ?? id) : "全局";

  return (
    <>
      <section className="surface-card">
        <div className="panel-heading">
          <div>
            <h2>价格台账作用域</h2>
            <p className="muted">
              每个作用域一行，展示当前价格、价格源映射与修订；锁定与计价版本按台账显示一次。全局时间轴在模型编辑页的台账编辑器中编辑，上游覆盖可在此直接编辑。
            </p>
          </div>
        </div>
        <div className="px-5 pb-5">
          <DataTable
            caption="价格台账作用域"
            captionHidden
            stickyLastColumn
            rows={rows}
            rowKey={(row) => `${row.ledger.ledger_id}:${row.scope.upstream_id ?? "global"}`}
            loading={loading || ledgers.isPending}
            error={failure}
            onRetry={retry}
            emptyTitle="暂无价格台账"
            emptyDescription="模型绑定价格台账后，这里按台账作用域展示当前价格；编辑入口在模型编辑页。"
            columns={[
              {
                key: "ledger",
                header: "台账",
                cell: (row) =>
                  row.first ? (
                    <div>
                      <strong>{row.ledger.name}</strong>
                      <div className="mt-1 flex flex-wrap items-center gap-2">
                        <StatusBadge tone={row.ledger.locked ? "warning" : "neutral"}>
                          {row.ledger.locked ? "已锁定" : "未锁定"}
                        </StatusBadge>
                        <span className="muted text-xs">
                          计价 v{row.ledger.pricing_version} · 绑定模型{" "}
                          {row.ledger.bound_model_count}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <span className="muted">
                      ↳<span className="visually-hidden">同一台账的另一个作用域</span>
                    </span>
                  ),
              },
              {
                key: "scope",
                header: "作用域",
                cell: (row) =>
                  row.scope.upstream_id ? (
                    <div>
                      <StatusBadge tone="warning">上游覆盖</StatusBadge>
                      <div className="muted text-xs">{upstreamName(row.scope.upstream_id)}</div>
                    </div>
                  ) : (
                    <StatusBadge>全局</StatusBadge>
                  ),
              },
              {
                key: "input",
                header: "输入",
                cell: (row) =>
                  row.scope.current ? (
                    <Money value={row.scope.current.input_usd_per_mtok} label="输入价格" />
                  ) : (
                    <span className="muted">无生效价格</span>
                  ),
              },
              {
                key: "cached",
                header: "缓存读",
                cell: (row) => (
                  <Money
                    value={row.scope.current?.cached_input_usd_per_mtok}
                    label="缓存读取价格"
                  />
                ),
              },
              {
                key: "output",
                header: "输出",
                cell: (row) => (
                  <Money value={row.scope.current?.output_usd_per_mtok} label="输出价格" />
                ),
              },
              {
                key: "source",
                header: "价格源映射",
                cell: (row) =>
                  row.scope.source_id && row.scope.source_model_id ? (
                    <div className="muted text-xs break-all">
                      {row.scope.source_id} / {row.scope.source_model_id}
                    </div>
                  ) : (
                    <span className="muted">未映射价格源</span>
                  ),
              },
              {
                key: "revision",
                header: "价格修订",
                cell: (row) =>
                  row.scope.price_revision_id ? (
                    <div>
                      <code className="text-xs break-all">
                        {row.scope.price_revision_id.slice(0, 8)}
                      </code>
                      <div className="muted text-xs">更新 {formatTime(row.scope.updated_at)}</div>
                    </div>
                  ) : (
                    <span className="muted">当前无修订</span>
                  ),
              },
              {
                key: "actions",
                header: "操作",
                cell: (row) => {
                  if (!row.boundModelId) {
                    return <span className="muted text-xs">无绑定模型</span>;
                  }
                  if (!row.first) {
                    return (
                      <button
                        type="button"
                        className="button button-secondary"
                        aria-label={`编辑 ${upstreamName(row.scope.upstream_id)} 覆盖`}
                        onClick={() => setEditing(row)}
                      >
                        编辑覆盖
                      </button>
                    );
                  }
                  return (
                    <Link
                      className="button button-secondary"
                      to={`/system/models/${encodeURIComponent(row.boundModelId)}/edit`}
                    >
                      编辑台账时间轴
                    </Link>
                  );
                },
              },
            ]}
          />
        </div>
      </section>
      {editing?.boundModelId && (
        <PriceTimelineDrawer
          modelId={editing.boundModelId}
          upstreamId={editing.scope.upstream_id ?? undefined}
          ledgerId={editing.ledger.ledger_id}
          affectedModels={(models ?? [])
            .filter((model) => model.price_ledger_id === editing.ledger.ledger_id)
            .map((model) => model.model_id)}
          ledgerLocked={
            list.find((item) => item.ledger_id === editing.ledger.ledger_id)?.locked ??
            editing.ledger.locked
          }
          title={`${upstreamName(editing.scope.upstream_id)} · ${editing.ledger.name}`}
          onLedgerLockChange={async () => {
            await client.invalidateQueries({ queryKey: ["price-ledgers"] });
          }}
          onSaved={async () => {
            await Promise.all([
              client.invalidateQueries({ queryKey: ["price-ledgers"] }),
              client.invalidateQueries({ queryKey: ["models"] }),
              client.invalidateQueries({ queryKey: ["price-timeline"] }),
              client.invalidateQueries({ queryKey: ["pricing-recalc-batches"] }),
            ]);
          }}
          onClose={() => setEditing(null)}
        />
      )}
      <RecalcPanel />
    </>
  );
}
