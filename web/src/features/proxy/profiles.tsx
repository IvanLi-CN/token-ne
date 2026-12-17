import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { useNavigate } from "react-router";
import type { Column } from "../../components/data-table";
import { FieldFailure } from "../../components/field-errors";
import { Button, StatusBadge } from "../../components/primitives";
import { Select } from "../../components/select";
import { Tooltip } from "../../components/tooltip";
import { formatTime } from "../../lib/format";
import { queryKeys } from "../../lib/query-client";
import { ActionGroup, DangerAction, Editor, errorMessage, Field } from "../models/management";
import { ManagementTable } from "../models/management-table";
import {
  type EgressProxy,
  type EgressProxyInput,
  egressApi,
  type Upstream,
  type UpstreamTrash,
  upstreamsApi,
} from "../upstreams/api";
import {
  EgressTestAction,
  egressAvailable,
  egressStateLabel,
  egressTone,
} from "../upstreams/egress";
import { proxySubscriptionsApi } from "./api";

function transportLabel(proxy: EgressProxy): string {
  const network = proxy.transport.network ?? "tcp";
  const details: string[] = [network];
  if (proxy.transport.mode) details.push(String(proxy.transport.mode));
  if (proxy.transport.path) details.push(proxy.transport.path);
  return details.join(" · ");
}

function tlsLabel(proxy: EgressProxy): string {
  const mode = proxy.tls.mode ?? "none";
  if (mode === "none") return "无 TLS";
  return proxy.tls.server_name ? `${mode} · ${proxy.tls.server_name}` : mode;
}

/** 订阅节点的连接字段只由刷新写入；启停和别名只发送管理员可改的字段。 */
function toggleBody(proxy: EgressProxy, enabled: boolean): EgressProxyInput {
  const base = {
    name: proxy.name,
    protocol: proxy.protocol,
    server: proxy.server,
    port: proxy.port,
    enabled,
  };
  return proxy.source === "subscription"
    ? base
    : { ...base, transport: proxy.transport, tls: proxy.tls };
}

/**
 * 本地别名：订阅节点只允许改显示名和启停，连接字段以只读方式展示，
 * 请求里不携带 transport/tls/credentials，避免触发 422 read-only。
 */
function AliasEditor({
  proxy,
  onClose,
  onSaved,
}: {
  proxy: EgressProxy;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const data = new FormData(event.currentTarget);
    setPending(true);
    setError(undefined);
    try {
      await egressApi.update(proxy.id, {
        ...toggleBody(proxy, proxy.enabled),
        name: String(data.get("name") ?? "").trim(),
      });
      setDirty(false);
      await onSaved();
      onClose();
    } catch (failure) {
      setError(failure);
    } finally {
      setPending(false);
    }
  }
  return (
    <Editor
      drawer
      title="编辑本地别名"
      description="订阅节点的协议、服务器、端口、传输、TLS 与凭据只由刷新写入；这里只能修改本地显示名。"
      onClose={onClose}
      pending={pending}
      dirty={dirty}
    >
      <form onSubmit={submit} onChange={() => setDirty(true)} className="flex flex-col gap-6">
        <fieldset disabled={pending} className="grid gap-5 sm:grid-cols-2">
          <Field label="本地显示名">
            <input
              className="input rounded-xl"
              name="name"
              required
              maxLength={128}
              defaultValue={proxy.name}
            />
          </Field>
          <Field label="来源">
            <input className="input rounded-xl" readOnly value={proxy.source} />
          </Field>
          <Field label="订阅中的原始名称">
            <input className="input rounded-xl" readOnly value={proxy.source_name ?? "—"} />
          </Field>
          <Field label="协议">
            <input className="input rounded-xl" readOnly value={proxy.protocol} />
          </Field>
          <Field label="服务器 / 端口">
            <input className="input rounded-xl" readOnly value={`${proxy.server}:${proxy.port}`} />
          </Field>
          <Field label="传输">
            <input className="input rounded-xl" readOnly value={transportLabel(proxy)} />
          </Field>
          <Field label="TLS">
            <input className="input rounded-xl" readOnly value={tlsLabel(proxy)} />
          </Field>
          <p className="muted text-sm sm:col-span-2">
            连接字段在刷新时原地更新并保留绑定；缺失节点重新出现后仍保持停用，需要重新启用。
          </p>
        </fieldset>
        <FieldFailure error={error} />
        <div className="dialog-actions">
          <Button className="rounded-xl" type="submit" disabled={pending}>
            {pending ? "保存中…" : "保存别名"}
          </Button>
        </div>
      </form>
    </Editor>
  );
}

export function ProfileSection() {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [alias, setAlias] = useState<EgressProxy>();
  const [busy, setBusy] = useState<string>();
  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [protocolFilter, setProtocolFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const proxies = useQuery({
    queryKey: queryKeys.egressProxies,
    queryFn: ({ signal }) => egressApi.list(signal),
  });
  const upstreams = useQuery({
    queryKey: queryKeys.upstreamsIncludingArchived,
    queryFn: async ({ signal }) => {
      const [live, archived] = await Promise.all([
        upstreamsApi.list(signal),
        upstreamsApi.listArchived(signal),
      ]);
      return [...live, ...archived];
    },
  });
  const subscriptions = useQuery({
    queryKey: queryKeys.proxySubscriptions,
    queryFn: ({ signal }) => proxySubscriptionsApi.list(signal),
  });
  const allProxies = proxies.data ?? [];
  const manualProxies = allProxies.filter((proxy) => proxy.source === "manual");
  const protocolOptions = [...new Set(allProxies.map((proxy) => proxy.protocol))].sort();
  const needle = query.trim().toLowerCase();
  const filteredProxies = allProxies.filter((proxy) => {
    if (sourceFilter === "manual" && proxy.source !== "manual") return false;
    if (
      sourceFilter.startsWith("subscription:") &&
      proxy.subscription_id !== sourceFilter.slice("subscription:".length)
    ) {
      return false;
    }
    if (protocolFilter !== "all" && proxy.protocol !== protocolFilter) return false;
    if (statusFilter === "available" && !egressAvailable(proxy)) return false;
    if (statusFilter === "unavailable" && egressAvailable(proxy)) return false;
    if (statusFilter === "missing" && proxy.source_state !== "missing") return false;
    if (statusFilter === "enabled" && !proxy.enabled) return false;
    if (statusFilter === "disabled" && proxy.enabled) return false;
    if (!needle) return true;
    return [
      proxy.name,
      proxy.source_name ?? "",
      proxy.protocol,
      proxy.server,
      `${proxy.server}:${proxy.port}`,
      proxy.id,
    ].some((value) => value.toLowerCase().includes(needle));
  });
  const filtersActive =
    query.trim() !== "" ||
    sourceFilter !== "all" ||
    protocolFilter !== "all" ||
    statusFilter !== "all";
  const resetFilters = () => {
    setQuery("");
    setSourceFilter("all");
    setProtocolFilter("all");
    setStatusFilter("all");
  };
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: queryKeys.egressProxies }),
      client.invalidateQueries({ queryKey: queryKeys.upstreams }),
      client.invalidateQueries({ queryKey: queryKeys.proxySubscriptions }),
    ]);
  };
  async function toggle(proxy: EgressProxy) {
    if (busy) throw new Error("另一个出站代理操作正在进行，请稍后重试。");
    setBusy(proxy.id);
    try {
      await egressApi.update(proxy.id, toggleBody(proxy, !proxy.enabled));
      await refresh();
    } finally {
      setBusy(undefined);
    }
  }
  type BoundUpstream = Upstream | UpstreamTrash;
  const upstreamLabel = (upstream: BoundUpstream): string =>
    "archived_at" in upstream && upstream.archived_at !== null
      ? `${upstream.name}（已归档）`
      : upstream.name;
  const boundUpstreams = (proxy: EgressProxy): BoundUpstream[] =>
    (upstreams.data ?? []).filter((upstream) => upstream.egress_proxy_ids.includes(proxy.id));
  const columns: Column<EgressProxy>[] = [
    {
      key: "source",
      header: "来源",
      cell: (proxy) => (
        <div>
          <StatusBadge tone={proxy.source === "subscription" ? "neutral" : "success"}>
            {proxy.source}
          </StatusBadge>
        </div>
      ),
    },
    {
      key: "name",
      header: "名称 / 协议",
      cell: (proxy) => (
        <div>
          <strong>{proxy.name}</strong>
          <p className="muted">{proxy.protocol}</p>
          {proxy.source_name && proxy.source_name !== proxy.name && (
            <p className="muted text-xs">{`订阅名：${proxy.source_name}`}</p>
          )}
        </div>
      ),
    },
    {
      key: "server",
      header: "服务器",
      minWidth: "180px",
      cell: (proxy) => (
        <Tooltip content={`${proxy.server}:${proxy.port}`}>
          <code className="block max-w-56 truncate">
            {proxy.server}:{proxy.port}
          </code>
        </Tooltip>
      ),
    },
    {
      key: "enabled",
      header: "有效状态",
      cell: (proxy) => (
        <StatusBadge tone={egressTone(proxy)}>
          {!proxy.enabled
            ? "已停用"
            : egressAvailable(proxy)
              ? "有效"
              : proxy.runtime_state === "degraded"
                ? "运行异常"
                : "等待生效"}
        </StatusBadge>
      ),
    },
    {
      key: "source_state",
      header: "来源状态",
      cell: (proxy) => (
        <div>
          <StatusBadge tone={proxy.source_state === "missing" ? "warning" : "neutral"}>
            {proxy.source_state}
          </StatusBadge>
          {proxy.source_state === "missing" ? (
            <p className="muted text-xs">已从订阅移除，等待重新出现</p>
          ) : proxy.last_seen_at ? (
            <p className="muted text-xs">最近出现 {formatTime(proxy.last_seen_at)}</p>
          ) : null}
        </div>
      ),
    },
    {
      key: "runtime",
      header: "端口 / 运行态",
      cell: (proxy) => (
        <div>
          <span className="tabular-nums">{proxy.inbound_port ?? "—"}</span>
          <p className="muted">{egressStateLabel(proxy)}</p>
          {proxy.last_error && <p className="field-error text-xs">{proxy.last_error}</p>}
        </div>
      ),
    },
    {
      key: "bound",
      header: "绑定上游",
      cell: (proxy) => {
        if (!upstreams.isSuccess) {
          return (
            <span className="muted">{upstreams.isError ? "绑定信息不可用" : "正在加载绑定…"}</span>
          );
        }
        const rows = boundUpstreams(proxy);
        return rows.length === 0 ? (
          <span className="muted">无</span>
        ) : (
          <ul className="m-0 list-none p-0">
            {rows.map((upstream) => (
              <li key={upstream.id}>{upstreamLabel(upstream)}</li>
            ))}
          </ul>
        );
      },
    },
    {
      key: "test",
      header: "最近测试（本次会话）",
      cell: (proxy) => <EgressTestAction key={proxy.updated_at} proxy={proxy} />,
    },
    {
      key: "actions",
      header: "操作",
      width: "200px",
      minWidth: "200px",
      cell: (proxy) => {
        const affected = boundUpstreams(proxy);
        const missing = proxy.source_state === "missing";
        const subscription = proxy.source === "subscription";
        const bindingText = upstreams.isSuccess
          ? affected.length
            ? `受影响上游：${affected.map(upstreamLabel).join("、")}。`
            : "当前没有上游绑定该出站代理。"
          : "绑定信息尚未加载，无法确认受影响上游；请稍后重试。";
        return (
          <div className="flex flex-col gap-2">
            <ActionGroup>
              {subscription ? (
                <Button variant="secondary" onClick={() => setAlias(proxy)}>
                  别名
                </Button>
              ) : (
                <Button
                  variant="secondary"
                  onClick={() =>
                    void navigate(`/system/proxy/egress/${encodeURIComponent(proxy.id)}/edit`)
                  }
                >
                  编辑
                </Button>
              )}
              {missing ? (
                <span className="muted text-xs">等待重新出现</span>
              ) : proxy.enabled ? (
                <DangerAction
                  label="停用"
                  title={`停用 ${proxy.name}？`}
                  description={`停用后该出站代理的 Xray 入站/出站被移除；绑定它的上游没有候选，新请求返回 503 no_upstream_available。不会解除绑定，也不会回退直连。${
                    bindingText
                  }`}
                  action={async () => {
                    await toggle(proxy);
                  }}
                />
              ) : (
                <DangerAction
                  label="启用"
                  title={`启用 ${proxy.name}？`}
                  description="启用前控制面会确认目标实例已加入 egress 网络并分配端口；未加入时返回 409 并拒绝启用。启用后由对账恢复入站、出站与路由。"
                  action={async () => {
                    await egressApi.update(proxy.id, toggleBody(proxy, true));
                    await refresh();
                  }}
                />
              )}
              {missing && !affected.length && upstreams.isSuccess && (
                <DangerAction
                  label="退役"
                  title={`退役 ${proxy.name}？`}
                  description="该订阅节点已从订阅移除且未被上游绑定；退役后不再参与刷新、路由和端口分配，节点身份与凭据保留。Web 暂不提供恢复或永久删除，需要时通过 API/CLI 执行 Purge，退役不可恢复。"
                  action={async () => {
                    await egressApi.remove(proxy.id);
                    await refresh();
                  }}
                />
              )}
              {!subscription && (
                <DangerAction
                  label="退役"
                  title={`退役 ${proxy.name}？`}
                  description="退役后该出站代理从 Xray 期望状态、端口分配和上游候选中移除；仍被上游绑定时绑定保留，绑定上游 fail closed 且不会回退直连。名称、节点身份和凭据保留；Web 暂不提供恢复或永久删除，需要时通过 API/CLI 执行 Purge，退役不可恢复。"
                  action={async () => {
                    await egressApi.remove(proxy.id);
                    await refresh();
                  }}
                />
              )}
            </ActionGroup>
            {affected.length > 0 && (
              <p className="muted text-xs">{`绑定：${affected.map(upstreamLabel).join("、")}`}</p>
            )}
          </div>
        );
      },
    },
  ];
  const addedColumns = columns.filter(
    (column) => column.key !== "source" && column.key !== "source_state",
  );
  return (
    <>
      <section
        id="profiles"
        className="surface-card anchor-card"
        aria-labelledby="profiles-heading"
      >
        <div className="panel-heading">
          <div>
            <h2 id="profiles-heading">添加的代理</h2>
            <p className="muted">
              管理员手工创建或粘贴导入的代理；订阅解析出的节点统一显示在下方全部代理中。
            </p>
          </div>
          <div className="panel-controls">
            <Button variant="secondary" onClick={() => void navigate("/system/proxy/import")}>
              粘贴导入节点
            </Button>
            <Button
              className="rounded-xl"
              onClick={() => void navigate("/system/proxy/egress/new")}
            >
              创建手工出站代理
            </Button>
          </div>
        </div>
        <div className="px-5 pb-5">
          <ManagementTable
            caption="添加的代理"
            stickyLastColumn
            rows={manualProxies}
            rowKey={(proxy) => proxy.id}
            rowLabel={(proxy) => proxy.name}
            loading={proxies.isPending}
            error={errorMessage(proxies.error)}
            onRetry={() => void proxies.refetch()}
            emptyTitle="暂无添加的代理"
            emptyDescription="创建手工出站代理或粘贴导入节点后，代理会出现在这里并可在下方全部代理中筛选。"
            emptyAction={
              <div className="flex flex-wrap justify-center gap-2">
                <Button
                  variant="secondary"
                  onClick={() => void navigate("/system/proxy/egress/new")}
                >
                  创建第一个出站代理
                </Button>
                <Button variant="secondary" onClick={() => void navigate("/system/proxy/import")}>
                  粘贴导入节点
                </Button>
              </div>
            }
            columns={addedColumns}
          />
        </div>
      </section>

      <section
        id="inventory"
        className="surface-card anchor-card"
        aria-labelledby="inventory-heading"
      >
        <div className="panel-heading">
          <div>
            <h2 id="inventory-heading">全部代理</h2>
            <p className="muted">
              汇总手工添加与订阅解析出的全部代理；可按来源、协议、状态和关键字筛选。
            </p>
          </div>
        </div>
        <div className="px-5 pb-5">
          <div className="mb-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
            <Field label="搜索代理">
              <input
                className="input rounded-xl"
                value={query}
                placeholder="名称、服务器、协议或 ID"
                aria-label="搜索代理"
                onChange={(event) => setQuery(event.target.value)}
              />
            </Field>
            <Field label="来源">
              <Select
                label="来源"
                value={sourceFilter}
                options={[
                  { value: "all", label: "全部来源" },
                  { value: "manual", label: "手工添加" },
                  ...(subscriptions.data ?? []).map((row) => ({
                    value: `subscription:${row.id}`,
                    label: row.name,
                  })),
                ]}
                onValueChange={setSourceFilter}
              />
            </Field>
            <Field label="协议">
              <Select
                label="协议"
                value={protocolFilter}
                options={[
                  { value: "all", label: "全部协议" },
                  ...protocolOptions.map((protocol) => ({ value: protocol, label: protocol })),
                ]}
                onValueChange={setProtocolFilter}
              />
            </Field>
            <Field label="状态">
              <Select
                label="状态"
                value={statusFilter}
                options={[
                  { value: "all", label: "全部状态" },
                  { value: "available", label: "有效" },
                  { value: "unavailable", label: "不可用" },
                  { value: "enabled", label: "已启用" },
                  { value: "disabled", label: "已停用" },
                  { value: "missing", label: "已缺失" },
                ]}
                onValueChange={setStatusFilter}
              />
            </Field>
            <div className="flex items-end">
              <Button variant="secondary" disabled={!filtersActive} onClick={resetFilters}>
                清除筛选
              </Button>
            </div>
          </div>
          <p className="mb-2 text-xs muted" role="status">
            {`显示 ${filteredProxies.length} / ${allProxies.length} 个代理`}
          </p>
          <ManagementTable
            caption="全部代理"
            stickyLastColumn
            rows={filteredProxies}
            rowKey={(proxy) => proxy.id}
            rowLabel={(proxy) => proxy.name}
            loading={proxies.isPending}
            error={errorMessage(proxies.error)}
            onRetry={() => void proxies.refetch()}
            emptyTitle={filtersActive ? "没有匹配的代理" : "暂无代理"}
            emptyDescription={
              filtersActive
                ? "调整搜索、来源、协议或状态后重试。"
                : "订阅刷新或手工创建后，系统内解析出的全部代理会汇总在这里。"
            }
            emptyAction={
              filtersActive ? (
                <Button variant="secondary" onClick={resetFilters}>
                  清除筛选
                </Button>
              ) : undefined
            }
            columns={columns}
          />
        </div>
      </section>

      {alias && <AliasEditor proxy={alias} onClose={() => setAlias(undefined)} onSaved={refresh} />}
    </>
  );
}
