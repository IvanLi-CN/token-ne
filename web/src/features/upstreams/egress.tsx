import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { Link, useBlocker, useNavigate, useParams } from "react-router";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { FieldFailure } from "../../components/field-errors";
import { Button, ErrorState, PageHeader, Spinner, StatusBadge } from "../../components/primitives";
import { queryKeys } from "../../lib/query-client";
import { errorMessage, FormError } from "../models/management";
import {
  type EgressProtocol,
  type EgressProxy,
  type EgressProxyInput,
  type EgressProxyTestResult,
  type EgressTLSMode,
  type EgressTransportNetwork,
  type EgressXHTTPMode,
  egressApi,
  type Upstream,
} from "./api";
import { type EgressCredentialAction, egressProxyBody } from "./egress-body";
import { EgressEditorFields } from "./egress-editor-fields";

export {
  egressNetworks,
  egressProtocols,
  egressTLSModes,
  egressXHTTPModes,
} from "./egress-options";

const runtimeLabels: Record<string, string> = {
  pending: "等待对账",
  swapping: "交换中",
  ready: "就绪",
  degraded: "运行异常",
  disabled: "已停用",
};
const swapPhaseLabels: Record<string, string> = {
  staged_added: "已新增暂存出站",
  route_staged: "已切换到暂存路由",
  old_removed: "已移除旧出站",
  stable_added: "已按稳定 tag 新增",
  route_stable: "已切回稳定路由",
};

/**
 * 有效路由资格只有一个事实来源：控制面计算的 `effective_enabled`。
 * 管理员启用但运行态 pending/degraded 时同样不可用，绝不降级成“直连”。
 */
export function egressAvailable(proxy: EgressProxy): boolean {
  return proxy.enabled && proxy.effective_enabled;
}

export function egressStateLabel(proxy: EgressProxy): string {
  if (!proxy.enabled) return "已停用";
  const runtime = runtimeLabels[proxy.runtime_state] ?? proxy.runtime_state;
  if (proxy.runtime_state === "swapping" && proxy.swap_phase)
    return `${runtime} · ${swapPhaseLabels[proxy.swap_phase] ?? proxy.swap_phase}`;
  return runtime;
}

export function egressTone(proxy: EgressProxy): "success" | "warning" | "error" | "neutral" {
  if (!proxy.enabled) return "neutral";
  if (egressAvailable(proxy)) return "success";
  if (proxy.runtime_state === "degraded") return "error";
  return "warning";
}

/** 绑定选择器展示不可用原因；缺失节点只等待重新出现，不降级为直连。 */
export function egressUnavailableReason(proxy: EgressProxy): string {
  if (proxy.source_state === "missing") return "missing（已从订阅移除）";
  if (!proxy.enabled) return "已停用";
  return egressStateLabel(proxy);
}

/** 绑定上游的出站展示。绑定出站代理不可用时显示不可用，不显示直连。 */
export function upstreamEgressLabel(
  upstream: Upstream,
  proxies: EgressProxy[] | undefined,
): { label: string; tone: "success" | "warning" | "error" | "neutral" } {
  const ids = upstream.egress_proxy_ids;
  if (ids.length === 0) return { label: "直连", tone: "neutral" };
  if (proxies === undefined) {
    return { label: `${ids.length} 个成员（未加载）`, tone: "warning" };
  }
  const rows = ids.map((id) => proxies?.find((row) => row.id === id));
  // 退役成员不再出现在 `GET /api/egress-proxies` 里，绑定却会保留到管理员
  // 移除：只在真的还没取到数据时才说“未加载”，否则标成退役。
  const members = rows.filter((row): row is EgressProxy => row !== undefined);
  const retired = ids.length - members.length;
  const retiredLabel = retired > 0 ? ` · ${retired} 个已退役` : "";
  if (members.length === 0) {
    return { label: `池 · ${retired} 个已退役成员 · 不可用`, tone: "error" };
  }
  const names = members.map((row) => row.name).join(" / ");
  const available = members.filter(egressAvailable).length;
  if (available === 0) return { label: `池 · ${names}${retiredLabel} · 不可用`, tone: "error" };
  if (available < members.length)
    return { label: `池 · ${names}${retiredLabel} · 部分不可用`, tone: "warning" };
  return { label: `池 · ${names}${retiredLabel}`, tone: "success" };
}

export function EgressTestAction({ proxy }: { proxy: EgressProxy }) {
  const [result, setResult] = useState<EgressProxyTestResult>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        variant="secondary"
        disabled={pending}
        onClick={() => {
          if (pending) return;
          setPending(true);
          setResult(undefined);
          setError(undefined);
          void egressApi
            .test(proxy.id)
            .then(setResult)
            .catch(setError)
            .finally(() => setPending(false));
        }}
      >
        {pending ? "测试中…" : "测试"}
      </Button>
      {!pending && !result && !error && <small className="muted">本次会话尚未测试</small>}
      {result && (
        <div role="status" className="max-w-72 whitespace-normal break-words">
          <StatusBadge tone={result.ok ? "neutral" : "error"}>
            {result.ok ? "出站可达" : "出站失败"}
          </StatusBadge>
          <p>
            HTTP {result.status ?? "未收到响应"} · {result.duration_ms} ms
          </p>
          {result.error_class && <p className="field-error">错误分类：{result.error_class}</p>}
        </div>
      )}
      <FormError error={error} />
    </div>
  );
}

export function EgressProxyEditor({
  proxy,
  onClose,
  onSaved,
}: {
  proxy: EgressProxy | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [protocol, setProtocol] = useState<EgressProtocol>(proxy?.protocol ?? "socks5");
  const [network, setNetwork] = useState<EgressTransportNetwork>(
    proxy?.transport?.network ?? "tcp",
  );
  const [xhttpMode, setXhttpMode] = useState<EgressXHTTPMode>(proxy?.transport?.mode ?? "auto");
  const [tlsMode, setTLSMode] = useState<EgressTLSMode>(proxy?.tls?.mode ?? "none");
  // keep / clear / replace：省略、null、对象。凭据值本身从不进入组件状态。
  const [credentialAction, setCredentialAction] = useState<EgressCredentialAction>(
    proxy ? "keep" : "replace",
  );
  const [hasCredentials, setHasCredentials] = useState(proxy?.has_credentials ?? false);
  const [enabled, setEnabled] = useState(proxy?.enabled ?? false);
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState(false);
  const blocker = useBlocker(dirty && !pending);
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    if (!dirty) return;
    const handler = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = event.currentTarget;
    let body: EgressProxyInput;
    try {
      body = egressProxyBody({
        data: new FormData(form),
        protocol,
        network,
        xhttpMode,
        tlsMode,
        credentialAction,
        subscription: proxy?.source === "subscription",
      });
    } catch (failure) {
      setError(failure);
      return;
    }
    setPending(true);
    setError(undefined);
    try {
      // The plaintext lives only in FormData for the duration of this request.
      const request = proxy ? egressApi.update(proxy.id, body) : egressApi.create(body);
      for (const input of form.querySelectorAll<HTMLInputElement>("input[type=password]"))
        input.value = "";
      const saved = await request;
      setHasCredentials(saved.has_credentials);
      setCredentialAction("keep");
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
    <>
      <PageHeader
        title={proxy ? "编辑出站代理" : "创建出站代理"}
        description="出站代理由控制面写入 Xray；core 只得到内部 SOCKS5 端点、出站代理 ID 和有效启用状态。凭据只写不读，请求发出即清空输入。"
        actions={
          <Link className="button button-secondary rounded-xl" to="/system/proxy#profiles">
            返回添加的代理
          </Link>
        }
      />
      <form
        onSubmit={submit}
        onChange={() => setDirty(true)}
        className="surface-card flex flex-col gap-5 p-5"
      >
        <EgressEditorFields
          proxy={proxy}
          error={error}
          pending={pending}
          protocol={protocol}
          setProtocol={setProtocol}
          network={network}
          setNetwork={setNetwork}
          xhttpMode={xhttpMode}
          setXhttpMode={setXhttpMode}
          tlsMode={tlsMode}
          setTLSMode={setTLSMode}
          credentialAction={credentialAction}
          setCredentialAction={setCredentialAction}
          hasCredentials={hasCredentials}
          enabled={enabled}
          setEnabled={setEnabled}
          setDirty={setDirty}
        />
        <FieldFailure error={error} />
        <div className="dialog-actions">
          <Button className="rounded-xl" type="submit" disabled={pending}>
            {pending ? "保存中…" : "保存出站代理"}
          </Button>
        </div>
      </form>
      <ConfirmDialog
        title="放弃未保存修改？"
        description="离开后出站代理编辑页中的修改将丢失。"
        open={blocker.state === "blocked"}
        onOpenChange={(open) => {
          if (!open) blocker.reset?.();
        }}
        onConfirm={() => blocker.proceed?.()}
      />
    </>
  );
}

function EgressBackLink() {
  return (
    <Link className="button button-secondary rounded-xl" to="/system/proxy#profiles">
      返回添加的代理
    </Link>
  );
}

export function EgressProxyEditorPage() {
  const { proxy_id } = useParams();
  const navigate = useNavigate();
  const client = useQueryClient();
  const proxies = useQuery({
    queryKey: queryKeys.egressProxies,
    queryFn: ({ signal }) => egressApi.list(signal),
    enabled: Boolean(proxy_id),
  });
  const close = () => void navigate("/system/proxy#profiles", { replace: true });
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: queryKeys.egressProxies }),
      client.invalidateQueries({ queryKey: queryKeys.upstreams }),
      client.invalidateQueries({ queryKey: queryKeys.proxySubscriptions }),
    ]);
  };
  if (!proxy_id) return <EgressProxyEditor proxy={null} onClose={close} onSaved={refresh} />;
  if (proxies.isPending) {
    return (
      <>
        <PageHeader title="编辑出站代理" actions={<EgressBackLink />} />
        <Spinner label="正在加载出站代理" />
      </>
    );
  }
  if (!proxies.data && proxies.isError) {
    return (
      <>
        <PageHeader title="编辑出站代理" actions={<EgressBackLink />} />
        <ErrorState
          message={errorMessage(proxies.error) ?? "出站代理加载失败"}
          onRetry={() => void proxies.refetch()}
        />
      </>
    );
  }
  const proxy = proxies.data?.find((row) => row.id === proxy_id);
  if (!proxy) {
    return (
      <>
        <PageHeader title="编辑出站代理" actions={<EgressBackLink />} />
        <ErrorState message="该出站代理不存在或已退役。" />
      </>
    );
  }
  return <EgressProxyEditor key={proxy.id} proxy={proxy} onClose={close} onSaved={refresh} />;
}
