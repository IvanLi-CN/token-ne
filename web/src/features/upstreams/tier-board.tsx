import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { GripVertical, RefreshCw, RotateCcw, Search } from "lucide-react";
import { Fragment, useMemo, useState } from "react";
import { Button, EmptyState, ErrorState, Spinner, StatusBadge } from "../../components/primitives";
import { ApiError } from "../../lib/api";
import { queryKeys } from "../../lib/query-client";
import { type Model, modelsApi } from "../models/api";
import { type Capability, type Upstream, type UpstreamTier, upstreamsApi } from "./api";
import { bindingTier, tierLabels, tierOptions, upstreamTier } from "./tier";

interface Binding {
  upstream: Upstream;
  capability: Capability;
}

interface Row {
  model: Model;
  bindings: Binding[];
}

function messageOf(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 409) return "档位已被其他修改更新，已重新加载，请重试。";
    if (error.status === 403) return "没有权限修改档位。";
    return error.message;
  }
  return error instanceof Error ? error.message : "保存失败";
}

/**
 * 档位看板：行是系统模型，列是绑定档位。拖动芯片只写一个
 * `(upstream, system model)` 的显式档位覆盖；“恢复默认”清除覆盖。
 */
export function TierBoard({ readOnly = false }: { readOnly?: boolean }) {
  const client = useQueryClient();
  const upstreams = useQuery({
    queryKey: queryKeys.upstreams,
    queryFn: ({ signal }) => upstreamsApi.list(signal),
  });
  const models = useQuery({
    queryKey: queryKeys.models,
    queryFn: ({ signal }) => modelsApi.list(signal),
  });
  const [filter, setFilter] = useState("");
  const [drag, setDrag] = useState<{ upstream: Upstream; modelId: string } | null>(null);
  const [over, setOver] = useState<{ modelId: string; tier: UpstreamTier } | null>(null);

  const rows = useMemo<Row[]>(() => {
    const list = [...(models.data ?? [])].sort((a, b) => a.model_id.localeCompare(b.model_id));
    return list.map((model) => ({
      model,
      bindings: (upstreams.data ?? [])
        .flatMap((upstream) =>
          upstream.models
            .filter((capability) => capability.model_id === model.model_id)
            .map((capability) => ({ upstream, capability })),
        )
        .sort((a, b) => a.upstream.name.localeCompare(b.upstream.name)),
    }));
  }, [models.data, upstreams.data]);

  const mutation = useMutation({
    mutationFn: ({
      upstream,
      modelId,
      tier,
    }: {
      upstream: Upstream;
      modelId: string;
      tier: UpstreamTier | null;
    }) =>
      upstreamsApi.setTier(upstream.id, modelId, {
        tier,
        capabilities_revision: upstream.capabilities_revision ?? 1,
      }),
    onMutate: async ({ upstream, modelId, tier }) => {
      await client.cancelQueries({ queryKey: queryKeys.upstreams });
      const previous = client.getQueryData<Upstream[]>(queryKeys.upstreams);
      client.setQueryData<Upstream[]>(queryKeys.upstreams, (current) =>
        current?.map((item) =>
          item.id === upstream.id
            ? {
                ...item,
                models: item.models.map((capability) =>
                  capability.model_id === modelId ? { ...capability, tier } : capability,
                ),
              }
            : item,
        ),
      );
      return { previous };
    },
    onError: (error, _variables, context) => {
      if (context?.previous) client.setQueryData(queryKeys.upstreams, context.previous);
      if (error instanceof ApiError && error.status === 409) {
        void client.invalidateQueries({ queryKey: queryKeys.upstreams });
      }
    },
    onSuccess: (updated) => {
      client.setQueryData<Upstream[]>(queryKeys.upstreams, (current) =>
        current?.map((item) => (item.id === updated.id ? updated : item)),
      );
    },
  });

  const visible = useMemo(() => {
    const query = filter.trim().toLowerCase();
    if (!query) return rows;
    return rows.filter(
      (row) =>
        row.model.model_id.toLowerCase().includes(query) ||
        row.bindings.some(({ upstream }) => upstream.name.toLowerCase().includes(query)),
    );
  }, [filter, rows]);

  function move(upstream: Upstream, modelId: string, target: UpstreamTier) {
    if (readOnly || mutation.isPending) return;
    const binding = upstream.models.find((capability) => capability.model_id === modelId);
    if (!binding) return;
    // Dropping into the column the chip already occupies is a no-op. Dragging
    // to a different column always writes an explicit override, even when the
    // target equals the inherited value.
    if (bindingTier(upstreamTier(upstream), binding.tier) === target) return;
    mutation.mutate({ upstream, modelId, tier: target });
  }

  function reset(upstream: Upstream, modelId: string) {
    if (readOnly || mutation.isPending) return;
    mutation.mutate({ upstream, modelId, tier: null });
  }

  function pending(upstreamId: string, modelId: string) {
    return (
      mutation.isPending &&
      mutation.variables?.upstream.id === upstreamId &&
      mutation.variables.modelId === modelId
    );
  }

  if (upstreams.isPending || models.isPending) {
    return <Spinner label="正在加载档位看板" />;
  }
  if (upstreams.isError || models.isError) {
    return (
      <ErrorState
        message={messageOf(upstreams.error ?? models.error)}
        onRetry={() => {
          void upstreams.refetch();
          void models.refetch();
        }}
      />
    );
  }
  if (rows.length === 0) {
    return (
      <EmptyState compact title="还没有系统模型">
        先在「系统 → 模型」创建系统模型，再回到这里调整上游档位。
      </EmptyState>
    );
  }

  return (
    <section className="surface-card tier-board" aria-label="上游档位看板">
      <div className="panel-heading">
        <div>
          <h2>档位看板</h2>
          <p className="muted">
            行是系统模型，列是绑定档位；拖动芯片只改该上游在这个模型上的档位。
          </p>
        </div>
        <div className="panel-controls">
          <label className="tier-board-filter">
            <Search size={15} aria-hidden="true" />
            <span className="visually-hidden">筛选模型或上游</span>
            <input
              className="input rounded-xl"
              value={filter}
              placeholder="筛选模型或上游"
              onChange={(event) => setFilter(event.target.value)}
            />
          </label>
          <Button
            variant="secondary"
            onClick={() => {
              void upstreams.refetch();
              void models.refetch();
            }}
          >
            <RefreshCw size={15} aria-hidden="true" />
            刷新
          </Button>
        </div>
      </div>
      {mutation.isError && (
        <p role="alert" className="tier-board-error">
          {messageOf(mutation.error)}
        </p>
      )}
      <div className="tier-board-scroll">
        <div className="tier-board-grid">
          <div className="tier-board-corner">系统模型</div>
          {tierOptions.map((tier) => (
            <div key={tier.value} className="tier-board-head">
              <span>{tier.label}</span>
              <code>{tier.value}</code>
            </div>
          ))}
          {visible.map((row) => {
            const disabled = !row.model.enabled || Boolean(row.model.shutdown_date);
            return (
              <Fragment key={row.model.model_id}>
                <div className={`tier-board-row-head${disabled ? " is-disabled" : ""}`}>
                  <code>{row.model.model_id}</code>
                  {(!row.model.enabled || row.model.shutdown_date || row.bindings.length === 0) && (
                    <div className="tier-board-row-badges">
                      {!row.model.enabled && <StatusBadge tone="warning">停用</StatusBadge>}
                      {row.model.shutdown_date && (
                        <StatusBadge tone="warning">下线 {row.model.shutdown_date}</StatusBadge>
                      )}
                      {row.bindings.length === 0 && (
                        <StatusBadge tone="warning">无上游</StatusBadge>
                      )}
                    </div>
                  )}
                </div>
                {tierOptions.map((tier) => {
                  const chips = row.bindings.filter(
                    ({ upstream, capability }) =>
                      bindingTier(upstreamTier(upstream), capability.tier) === tier.value,
                  );
                  const isOver =
                    over?.tier === tier.value &&
                    over.modelId === row.model.model_id &&
                    drag !== null;
                  return (
                    <fieldset
                      key={tier.value}
                      className={`tier-board-cell${isOver ? " is-over" : ""}${disabled ? " is-disabled" : ""}`}
                      data-tier={tier.value}
                      aria-label={`${row.model.model_id} · ${tier.label}`}
                      onDragOver={(event) => {
                        if (
                          readOnly ||
                          mutation.isPending ||
                          !drag ||
                          drag.modelId !== row.model.model_id
                        )
                          return;
                        event.preventDefault();
                        event.dataTransfer.dropEffect = "move";
                        setOver({ modelId: row.model.model_id, tier: tier.value });
                      }}
                      onDragLeave={(event) => {
                        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                          setOver(null);
                        }
                      }}
                      onDrop={(event) => {
                        event.preventDefault();
                        if (drag && drag.modelId === row.model.model_id) {
                          move(drag.upstream, drag.modelId, tier.value);
                        }
                        setDrag(null);
                        setOver(null);
                      }}
                    >
                      {chips.map(({ upstream, capability }) => {
                        const effective = bindingTier(upstreamTier(upstream), capability.tier);
                        const busy = pending(upstream.id, capability.model_id);
                        return (
                          <fieldset
                            key={`${upstream.id}:${capability.model_id}`}
                            className="tier-chip"
                            draggable={!readOnly && !mutation.isPending}
                            data-override={capability.tier != null || undefined}
                            data-pending={busy || undefined}
                            title={`${upstream.name} · ${tierLabels[effective]} · ${
                              capability.tier != null ? "显式覆盖" : "继承上游档位"
                            }`}
                            aria-label={`${upstream.name}，${tierLabels[effective]}，${
                              capability.tier != null ? "显式覆盖" : "继承上游档位"
                            }`}
                            onDragStart={(event) => {
                              if (readOnly || mutation.isPending) {
                                event.preventDefault();
                                return;
                              }
                              setDrag({ upstream, modelId: capability.model_id });
                              event.dataTransfer.effectAllowed = "move";
                              event.dataTransfer.setData("text/plain", upstream.id);
                            }}
                            onDragEnd={() => {
                              setDrag(null);
                              setOver(null);
                            }}
                          >
                            <GripVertical size={12} aria-hidden="true" className="tier-chip-grip" />
                            <span className="tier-chip-name">{upstream.name}</span>
                            <span
                              className={`tier-chip-marker ${
                                capability.tier != null ? "is-override" : "is-inherit"
                              }`}
                            >
                              {capability.tier != null ? "覆盖" : "继承"}
                            </span>
                            {capability.tier != null && !readOnly && !mutation.isPending && (
                              <button
                                type="button"
                                className="tier-chip-reset"
                                draggable={false}
                                onMouseDown={(event) => event.stopPropagation()}
                                onDragStart={(event) => event.preventDefault()}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  reset(upstream, capability.model_id);
                                }}
                                aria-label={`恢复 ${upstream.name} 在 ${row.model.model_id} 的默认档位`}
                                title="恢复默认（清除覆盖）"
                              >
                                <RotateCcw size={11} aria-hidden="true" />
                              </button>
                            )}
                          </fieldset>
                        );
                      })}
                      {chips.length === 0 && (
                        <span className="tier-board-empty" aria-hidden="true">
                          —
                        </span>
                      )}
                    </fieldset>
                  );
                })}
              </Fragment>
            );
          })}
        </div>
      </div>
      {visible.length === 0 && (
        <p className="tier-board-no-match" role="status">
          没有匹配的模型或上游。
        </p>
      )}
      <p className="muted tier-board-note">
        同一列内按上游名称排序，不代表路由优先级；拖动写入显式覆盖，恢复默认回到继承。
      </p>
    </section>
  );
}
