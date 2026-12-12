import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleHelp } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Link, useBlocker, useNavigate, useParams } from "react-router";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { FieldFailure, fieldInvalid } from "../../components/field-errors";
import {
  Button,
  EmptyState,
  ErrorState,
  PageHeader,
  Spinner,
  StatusBadge,
  Switch,
} from "../../components/primitives";
import { SegmentedSwitch } from "../../components/segmented";
import { Tooltip } from "../../components/tooltip";
import { formatTime } from "../../lib/format";
import { queryKeys } from "../../lib/query-client";
import { useBusinessTimezone } from "../../lib/timezone";
import { errorMessage, Field } from "../models/management";
import { cronLabel } from "../schedule/cron";
import { type EgressProxy, egressApi } from "../upstreams/api";
import { type ProxyImportView, type ProxySubscription, proxySubscriptionsApi } from "./api";

function ValidationPreview({ result }: { result: ProxyImportView }) {
  const valid = result.entries.filter((entry) => entry.status === "valid");
  const invalid = result.entries.filter((entry) => entry.status !== "valid");
  return (
    <div role="status" aria-label="订阅验证结果" className="grid gap-2">
      <p>
        {valid.length > 0 ? (
          <>
            <StatusBadge tone="success">验证通过</StatusBadge>
            {` 格式 ${result.format} · 可解析节点 ${valid.length} 条`}
          </>
        ) : (
          <>
            <StatusBadge tone="warning">未解析到有效节点</StatusBadge>
            {` 格式 ${result.format}`}
          </>
        )}
      </p>
      {valid.slice(0, 5).map((entry, index) => (
        <p key={`${entry.line ?? index}-${entry.name ?? index}`} className="muted text-sm">
          {`${entry.name || entry.server || "未命名"} · ${entry.protocol ?? "未知协议"} · ${entry.server ?? "?"}:${entry.port ?? "?"} · 凭据 ${entry.has_credentials ? "已提供" : "无"}`}
        </p>
      ))}
      {valid.length > 5 && <p className="muted text-sm">{`另有 ${valid.length - 5} 条有效节点`}</p>}
      {invalid.map((entry, index) => (
        <p key={`${entry.line ?? index}-invalid`} className="field-error text-sm">
          {`第 ${entry.line ?? index + 1} 行：${entry.code ?? entry.status} · ${entry.message ?? "无法解析"}`}
        </p>
      ))}
    </div>
  );
}

function nodeState(proxy: EgressProxy): {
  tone: "success" | "warning" | "error" | "neutral";
  label: string;
} {
  if (proxy.source_state === "missing") return { tone: "warning", label: "已从订阅移除" };
  if (proxy.effective_enabled) return { tone: "success", label: "生效" };
  if (proxy.enabled) return { tone: "warning", label: "已启用，未生效" };
  return { tone: "neutral", label: "停用" };
}

function NodeTable({ nodes }: { nodes: EgressProxy[] }) {
  return (
    <div className="table-scroll">
      <table>
        <caption className="visually-hidden">订阅节点</caption>
        <thead>
          <tr>
            <th scope="col">节点</th>
            <th scope="col">协议</th>
            <th scope="col">服务器</th>
            <th scope="col">传输 / TLS</th>
            <th scope="col">状态</th>
          </tr>
        </thead>
        <tbody>
          {nodes.map((node) => {
            const state = nodeState(node);
            return (
              <tr key={node.id}>
                <td>
                  <strong>{node.source_name ?? node.name}</strong>
                  <p className="muted text-xs">{node.source_name ? node.name : "订阅节点"}</p>
                </td>
                <td>{node.protocol}</td>
                <td className="font-mono text-xs">
                  {node.server}:{node.port}
                </td>
                <td className="text-xs">
                  {node.transport.network ?? "tcp"} · {node.tls.mode ?? "none"}
                </td>
                <td>
                  <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function NodeCards({ nodes }: { nodes: EgressProxy[] }) {
  return (
    <ul className="grid gap-0">
      {nodes.map((node) => {
        const state = nodeState(node);
        return (
          <li
            key={node.id}
            className="border-t border-[var(--border-quiet)] py-4 first:border-t-0 first:pt-0 last:pb-0"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <strong className="block break-all">{node.source_name ?? node.name}</strong>
                <p className="muted mt-1 break-all text-xs">
                  {node.source_name ? node.name : "订阅节点"}
                </p>
              </div>
              <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
            </div>
            <div className="mt-3 grid gap-2">
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
                <span>
                  <span className="muted">协议 </span>
                  {node.protocol}
                </span>
                <span>
                  <span className="muted">传输 </span>
                  {node.transport.network ?? "tcp"}
                </span>
                <span>
                  <span className="muted">TLS </span>
                  {node.tls.mode ?? "none"}
                </span>
              </div>
              <p className="break-all font-mono text-[11px] text-muted">
                {node.server}:{node.port}
              </p>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function BackLink() {
  return (
    <Link className="button button-secondary rounded-xl" to="/system/proxy#subscriptions">
      返回订阅
    </Link>
  );
}

function SubscriptionForm({
  subscription,
  initialURL = "",
}: {
  subscription: ProxySubscription | null;
  initialURL?: string;
}) {
  const { zone } = useBusinessTimezone();
  const navigate = useNavigate();
  const client = useQueryClient();
  const [name, setName] = useState(subscription?.name ?? "");
  const [url, setUrl] = useState(initialURL);
  const [urlFocused, setUrlFocused] = useState(false);
  const [enabled, setEnabled] = useState(subscription?.enabled ?? true);
  const [validation, setValidation] = useState<ProxyImportView>();
  const [validating, setValidating] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [tab, setTab] = useState<"edit" | "preview">("edit");
  const [dirty, setDirty] = useState(false);
  // URL 由 loader 异步读取；只在用户尚未编辑时跟随新读取结果。
  const [urlDirty, setUrlDirty] = useState(false);
  const validateSequence = useRef(0);
  const editing = Boolean(subscription);
  const blocker = useBlocker(dirty && !pending);

  useEffect(() => {
    if (!urlDirty) setUrl(initialURL);
  }, [initialURL, urlDirty]);
  useEffect(() => {
    if (!dirty) return;
    const handler = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  const nodes = useQuery({
    queryKey: queryKeys.egressProxies,
    queryFn: ({ signal }) => egressApi.list(signal),
    enabled: editing,
  });
  const subscriptionNodes =
    nodes.data?.filter((node) => node.subscription_id === subscription?.id) ?? [];

  function invalidateValidation() {
    validateSequence.current += 1;
    setValidation(undefined);
    setValidating(false);
  }

  async function validate() {
    if (validating) return;
    const target = url.trim();
    if (!target) return;
    const sequence = ++validateSequence.current;
    setValidating(true);
    setError(undefined);
    setValidation(undefined);
    try {
      const result = await proxySubscriptionsApi.validate(target);
      // URL 在请求期间被修改时，旧结果不能覆盖当前表单状态。
      if (sequence !== validateSequence.current) return;
      setValidation(result);
      setTab("preview");
    } catch (failure) {
      if (sequence !== validateSequence.current) return;
      setError(failure);
    } finally {
      if (sequence === validateSequence.current) setValidating(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (!name.trim()) {
      setError(new Error("请填写订阅名称。"));
      return;
    }
    if (!subscription && !url.trim()) {
      setError(new Error("创建订阅必须填写 URL。"));
      return;
    }
    setPending(true);
    setError(undefined);
    const body = {
      name: name.trim(),
      url: url.trim(),
      enabled,
    };
    try {
      if (subscription) await proxySubscriptionsApi.update(subscription.id, body);
      else await proxySubscriptionsApi.create(body);
      await Promise.all([
        client.invalidateQueries({ queryKey: queryKeys.proxySubscriptions }),
        client.invalidateQueries({ queryKey: queryKeys.egressProxies }),
        client.invalidateQueries({ queryKey: queryKeys.scheduledTasks }),
        client.invalidateQueries({ queryKey: queryKeys.upstreams }),
      ]);
      setDirty(false);
      void navigate("/system/proxy#subscriptions", { replace: true });
    } catch (failure) {
      setError(failure);
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <PageHeader
        title={subscription ? "编辑代理订阅" : "新增代理订阅"}
        description={
          subscription
            ? "URL 是凭据，编辑页不会读取完整 URL；留空保存保留原值。显式显示/复制请在订阅列表操作。"
            : "URL 只写不读；可先验证并预览节点，保存后由全局计划任务按 cron 刷新。"
        }
        actions={<BackLink />}
      />
      <SegmentedSwitch label="订阅编辑视图" className="segmented-switch editor-tabs">
        <button type="button" aria-pressed={tab === "edit"} onClick={() => setTab("edit")}>
          编辑
        </button>
        <button type="button" aria-pressed={tab === "preview"} onClick={() => setTab("preview")}>
          节点预览
        </button>
      </SegmentedSwitch>
      <form onSubmit={submit} className="grid gap-6">
        <fieldset disabled={pending} className="flex flex-col gap-6">
          <section
            className={`surface-card editor-tab-panel${tab === "edit" ? " is-active" : ""}`}
            aria-labelledby="subscription-edit-heading"
          >
            <div className="panel-heading">
              <div>
                <h2 id="subscription-edit-heading">订阅信息</h2>
              </div>
            </div>
            <div className="grid gap-5 px-5 pb-5">
              <div className="grid gap-5 md:grid-cols-3">
                <Field label="名称">
                  <input
                    className="input rounded-xl"
                    name="name"
                    required
                    maxLength={100}
                    value={name}
                    onChange={(event) => {
                      setName(event.target.value);
                      setDirty(true);
                    }}
                    aria-invalid={fieldInvalid(error, "name")}
                  />
                </Field>
                <div className="md:col-span-2">
                  <Field
                    label="订阅 URL"
                    hint={
                      subscription
                        ? "不会自动读取完整 URL；留空表示保留原 URL，粘贴新 URL 才会更新。"
                        : "支持 Raw URI、Base64 与 Clash YAML；默认只允许 https。"
                    }
                  >
                    <input
                      className="input rounded-xl"
                      name="url"
                      type={subscription && !urlFocused ? "password" : "text"}
                      autoComplete="off"
                      placeholder={
                        subscription ? "留空保留原 URL" : "https://example.com/subscribe"
                      }
                      required={!subscription}
                      value={url}
                      onFocus={() => setUrlFocused(true)}
                      onBlur={() => setUrlFocused(false)}
                      onChange={(event) => {
                        setUrl(event.target.value);
                        setUrlDirty(true);
                        setDirty(true);
                        invalidateValidation();
                      }}
                      aria-invalid={fieldInvalid(error, "url")}
                    />
                  </Field>
                </div>
              </div>
              <div className="grid gap-4 sm:grid-cols-3 sm:items-start">
                <div className="flex min-h-10 items-center gap-3">
                  <span className="field-label">启用计划刷新</span>
                  <Switch
                    checked={enabled}
                    label="启用计划刷新"
                    onChange={(next) => {
                      setEnabled(next);
                      setDirty(true);
                    }}
                  />
                </div>
                {subscription && (
                  <>
                    <div className="field">
                      <span className="field-label">上次刷新</span>
                      <p className="tabular-nums">{formatTime(subscription.last_refresh_at)}</p>
                    </div>
                    <div className="field">
                      <span className="field-label">下次刷新</span>
                      <p className="tabular-nums">
                        {enabled ? formatTime(subscription.next_run_at) : "已停用（无计划）"}
                      </p>
                    </div>
                  </>
                )}
              </div>
              {subscription && (
                <p className="muted text-xs">
                  当前全局刷新频率：{cronLabel(subscription.cron_expression, zone)}
                  ；由所有订阅共享，请在 <Link to="/system/tasks">计划任务</Link> 中调整。
                </p>
              )}
            </div>
            <FieldFailure error={error} />
            <div className="flex flex-wrap items-center justify-between gap-3 px-5 pb-5">
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  disabled={validating || pending || !url.trim()}
                  onClick={() => void validate()}
                >
                  {validating ? "验证中…" : "验证并预览"}
                </Button>
                <Tooltip content="验证会抓取并解析 URL，不保存订阅；失败时保留输入并按稳定分类返回安全错误。">
                  <Button variant="secondary" ghost aria-label="查看验证说明">
                    <CircleHelp size={15} aria-hidden="true" />
                  </Button>
                </Tooltip>
              </div>
              <Button className="rounded-xl" type="submit" disabled={pending || validating}>
                {pending ? "保存中…" : "保存订阅"}
              </Button>
            </div>
          </section>
        </fieldset>
      </form>
      <ConfirmDialog
        title="放弃未保存修改？"
        description="离开后订阅编辑页中的修改将丢失。"
        open={blocker.state === "blocked"}
        onOpenChange={(open) => {
          if (!open) blocker.reset?.();
        }}
        onConfirm={() => blocker.proceed?.()}
      />
      <section
        className={`surface-card editor-tab-panel${tab === "preview" ? " is-active" : ""}`}
        aria-labelledby="subscription-preview-heading"
      >
        <div className="panel-heading">
          <div>
            <h2 id="subscription-preview-heading">节点预览</h2>
            <p className="muted">
              {subscription
                ? `当前已存储 ${subscriptionNodes.length} 个节点；验证新 URL 后会额外显示本次解析结果。`
                : "验证 URL 后在这里查看可解析节点；保存并刷新后节点才会写入代理库存。"}
            </p>
          </div>
          {subscription && (
            <div className="panel-controls">
              <Link className="button button-secondary rounded-xl" to="/system/proxy#inventory">
                全部代理
              </Link>
            </div>
          )}
        </div>
        <div className="grid gap-5 px-5 pb-5">
          {validation && (
            <div className="grid gap-2">
              <h3>本次验证结果</h3>
              <ValidationPreview result={validation} />
            </div>
          )}
          {subscription ? (
            nodes.isPending ? (
              <Spinner label="正在加载订阅节点" />
            ) : nodes.isError ? (
              <ErrorState
                message={errorMessage(nodes.error) ?? "订阅节点加载失败"}
                onRetry={() => void nodes.refetch()}
              />
            ) : subscriptionNodes.length > 0 ? (
              <>
                <div className="hidden md:block">
                  <NodeTable nodes={subscriptionNodes} />
                </div>
                <div className="md:hidden">
                  <NodeCards nodes={subscriptionNodes} />
                </div>
              </>
            ) : (
              <EmptyState compact title="尚无已存储节点">
                保存后由计划任务按 cron 刷新；也可在订阅列表点击「立即刷新」后再回来查看。
              </EmptyState>
            )
          ) : !validation ? (
            <EmptyState compact title="尚未验证">
              填写订阅 URL 并点击「验证并预览」，这里会显示可解析节点。
            </EmptyState>
          ) : null}
        </div>
      </section>
    </>
  );
}

function SubscriptionEditorLoader({ subscription }: { subscription: ProxySubscription }) {
  return <SubscriptionForm key={subscription.id} subscription={subscription} />;
}

export function ProxySubscriptionEditorPage() {
  const { subscription_id } = useParams();
  const subscriptions = useQuery({
    queryKey: queryKeys.proxySubscriptions,
    queryFn: ({ signal }) => proxySubscriptionsApi.list(signal),
    enabled: Boolean(subscription_id),
  });
  if (!subscription_id) return <SubscriptionForm subscription={null} />;
  if (subscriptions.isPending) {
    return (
      <>
        <PageHeader title="编辑代理订阅" actions={<BackLink />} />
        <Spinner label="正在加载订阅" />
      </>
    );
  }
  if (subscriptions.isError) {
    return (
      <>
        <PageHeader title="编辑代理订阅" actions={<BackLink />} />
        <ErrorState
          message={errorMessage(subscriptions.error) ?? "订阅加载失败"}
          onRetry={() => void subscriptions.refetch()}
        />
      </>
    );
  }
  const subscription = subscriptions.data?.find((row) => row.id === subscription_id);
  if (!subscription) {
    return (
      <>
        <PageHeader title="编辑代理订阅" actions={<BackLink />} />
        <ErrorState message="该订阅不存在或已退役。" />
      </>
    );
  }
  return <SubscriptionEditorLoader subscription={subscription} />;
}
