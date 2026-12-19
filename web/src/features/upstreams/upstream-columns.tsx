import * as Popover from "@radix-ui/react-popover";
import type { UseQueryResult } from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { useRef, useState } from "react";
import { Link, type NavigateFunction } from "react-router";
import { ConfirmDialog } from "../../components/confirm-dialog";
import type { Column } from "../../components/data-table";
import { Button, StatusBadge } from "../../components/primitives";
import { SegmentedControl } from "../../components/segmented";
import { Tooltip } from "../../components/tooltip";
import {
  compressionAlgorithmText,
  compressionLevelText,
  effectiveRequestCompression,
} from "../../lib/compression";
import { formatTime } from "../../lib/format";
import type { DataPlaneSettings } from "../cores/api";
import { ActionGroup, DangerAction, errorMessage, FormError } from "../models/management";
import {
  type EgressProxy,
  type TestResult,
  type Upstream,
  type UpstreamTier,
  type UpstreamUpdate,
  upstreamsApi,
} from "./api";
import { upstreamEgressLabel } from "./egress";
import { upstreamDetailPath, upstreamDetailSourceState } from "./paths";
import { tierLabels, tierOptions, tierTones, upstreamTier } from "./tier";
import { timeouts } from "./upstream-editor";

function editable(upstream: Upstream): UpstreamUpdate {
  const tier = upstreamTier(upstream);
  return {
    name: upstream.name,
    kind: upstream.kind,
    base_url: upstream.base_url,
    auth_style: upstream.auth_style,
    wire_protocol: upstream.wire_protocol ?? null,
    enabled: tier !== "disabled",
    tier,
    egress_proxy_ids: upstream.egress_proxy_ids,
    egress_selection: upstream.egress_selection,
    request_compression_algorithm: upstream.request_compression_algorithm ?? null,
    provider_preset: upstream.provider_preset ?? null,
    compatibility: upstream.compatibility ?? null,
    models: upstream.models,
    capabilities_revision: upstream.capabilities_revision,
    // The update API requires the field on every PUT; 1 is the stored default.
    image_max_attempts: upstream.image_max_attempts ?? 1,
    ...Object.fromEntries(
      timeouts.filter(([key]) => upstream[key] !== undefined).map(([key]) => [key, upstream[key]]),
    ),
  };
}

export function upstreamSource(upstream: Upstream): {
  label: string;
  tone: "neutral" | "success" | "warning";
  detail?: string;
} {
  switch (upstream.source?.type) {
    case "hub_companion":
      return {
        label: "HUB Companion",
        tone: "success",
        detail: upstream.source.hub_key_name ?? upstream.source.hub_key_id,
      };
    case "system_api_key":
      return {
        label: "系统 API Key",
        tone: "warning",
        detail: upstream.source.system_api_key_name,
      };
    default:
      return { label: "手动", tone: "neutral" };
  }
}

function TestAction({ upstream }: { upstream: Upstream }) {
  const [result, setResult] = useState<TestResult>();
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
          void upstreamsApi
            .test(upstream.id)
            .then(setResult)
            .catch(setError)
            .finally(() => setPending(false));
        }}
      >
        {pending ? "测试中…" : "测试连接"}
      </Button>
      {!pending && !result && !error && <small className="muted">本次会话尚未测试</small>}
      {result && (
        <div role="status" className="max-w-72 whitespace-normal break-words">
          <StatusBadge tone={result.ok ? "neutral" : "error"}>
            {result.ok ? "测试成功" : "测试失败"}
          </StatusBadge>
          <p>
            HTTP {result.status ?? "未收到响应"} · {result.duration_ms} ms
          </p>
          {result.error && <p className="field-error">{result.error}</p>}
        </div>
      )}
      <FormError error={error} />
    </div>
  );
}

function TierAction({ upstream, refresh }: { upstream: Upstream; refresh: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [confirming, setConfirming] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const current = upstreamTier(upstream);
  async function apply(tier: UpstreamTier): Promise<boolean> {
    if (pending) return false;
    setPending(true);
    setError(undefined);
    try {
      const latest = await upstreamsApi.get(upstream.id);
      await upstreamsApi.update(upstream.id, {
        ...editable(latest),
        enabled: tier !== "disabled",
        tier,
      });
      await refresh();
      setOpen(false);
      return true;
    } catch (next) {
      setError(next);
      return false;
    } finally {
      setPending(false);
    }
  }
  function choose(tier: UpstreamTier) {
    if (tier === current) return;
    if (tier === "disabled") {
      setError(undefined);
      setOpen(false);
      setConfirming(true);
      return;
    }
    void apply(tier);
  }
  return (
    <>
      <Popover.Root
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setError(undefined);
        }}
      >
        <Popover.Trigger asChild>
          <Button
            ref={triggerRef}
            variant="secondary"
            disabled={pending}
            aria-label={`切换 ${upstream.name} 的档位`}
          >
            档位 <ChevronDown size={14} aria-hidden="true" />
          </Button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            align="end"
            sideOffset={6}
            aria-label={`${upstream.name} 的档位`}
            className="z-50 w-80 rounded-md border border-[var(--border)] bg-[var(--surface-raised)] p-3 text-sm shadow-lg"
          >
            <p className="mb-2 font-medium">上游档位</p>
            <SegmentedControl
              label={`${upstream.name} 的档位`}
              value={current}
              options={tierOptions}
              disabled={pending}
              onChange={(next) => choose(next as UpstreamTier)}
            />
            <p className="muted mt-2 text-xs">
              主力优先，普通次之，兜底只在主力/普通不可用时进入；禁入保留目录同步但不参与路由；关闭停止批量目录同步。
            </p>
            {pending && <p className="muted mt-2 text-xs">保存中…</p>}
            <FormError error={error} />
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      <ConfirmDialog
        open={confirming}
        restoreFocusTo={triggerRef}
        onOpenChange={(next) => {
          setConfirming(next);
          if (!next) setError(undefined);
        }}
        title={`关闭 ${upstream.name}？`}
        description={`关闭后停止批量目录同步。${
          upstream.egress_proxy_ids.length > 0
            ? "出站代理绑定保留；池内成员全部不可用时该上游没有候选，不会回退直连。"
            : ""
        }`}
        confirmLabel="确认关闭"
        pending={pending}
        error={errorMessage(error)}
        onConfirm={() => {
          if (pending) return;
          void apply("disabled").then((ok) => {
            if (ok) setConfirming(false);
          });
        }}
      />
    </>
  );
}

export function upstreamColumns({
  egressProxies,
  dataPlane,
  navigate,
  refresh,
  onCatalog,
}: {
  egressProxies: UseQueryResult<EgressProxy[]>;
  dataPlane: UseQueryResult<DataPlaneSettings>;
  navigate: NavigateFunction;
  refresh: () => Promise<void>;
  onCatalog: (upstream: Upstream) => void;
}): Column<Upstream>[] {
  const revisionColumns: Column<Upstream>[] = [
    {
      key: "capabilities_revision",
      header: "能力版本",
      cell: (upstream) => <span className="tabular-nums">{upstream.capabilities_revision}</span>,
    },
  ];
  return [
    {
      key: "name",
      header: "名称 / 类型",
      cell: (upstream) => (
        <div>
          <Link
            to={upstreamDetailPath(upstream.id)}
            state={upstreamDetailSourceState("list")}
            className="font-semibold"
          >
            {upstream.name}
          </Link>
          <p className="muted">{upstream.kind}</p>
        </div>
      ),
    },
    {
      key: "source",
      header: "来源",
      cell: (upstream) => {
        const source = upstreamSource(upstream);
        return (
          <div>
            <StatusBadge tone={source.tone}>{source.label}</StatusBadge>
            {source.detail && <p className="muted text-xs">{source.detail}</p>}
          </div>
        );
      },
    },
    {
      key: "url",
      header: "Base URL",
      cell: (upstream) => (
        <Tooltip content={upstream.base_url}>
          <span className="block max-w-40 truncate">{upstream.base_url}</span>
        </Tooltip>
      ),
    },
    {
      key: "auth",
      header: "认证 / 密钥",
      cell: (upstream) => (
        <div>
          {upstream.auth_style}
          <p className="muted">{upstream.api_key_hint ?? "未返回掩码"}</p>
        </div>
      ),
    },
    {
      key: "enabled",
      header: "状态",
      cell: (upstream) => {
        const tier = upstreamTier(upstream);
        return (
          <div>
            <StatusBadge tone={tierTones[tier]}>{tierLabels[tier]}</StatusBadge>
            <p className="muted text-xs">更新于 {formatTime(upstream.updated_at)}</p>
          </div>
        );
      },
    },
    {
      key: "egress",
      header: "出站",
      cell: (upstream) => {
        const egress = upstreamEgressLabel(upstream, egressProxies.data);
        return <StatusBadge tone={egress.tone}>{egress.label}</StatusBadge>;
      },
    },
    {
      key: "compression",
      header: "请求压缩",
      cell: (upstream) => {
        const policy = effectiveRequestCompression(upstream, dataPlane.data);
        return (
          <div>
            <span>{compressionAlgorithmText(policy.algorithm)}</span>
            <p className="muted text-xs">
              {`${compressionLevelText(policy.level)} · 算法${policy.algorithmInherited ? "继承" : "覆盖"} · 级别全局`}
            </p>
            {dataPlane.isPending && <p className="muted text-xs">正在读取全局默认…</p>}
            {dataPlane.isError && (
              <p className="muted text-xs">
                {dataPlane.data === undefined
                  ? policy.algorithmInherited
                    ? "全局默认读取失败，算法与级别以上为回退值"
                    : "全局默认读取失败，级别以上为回退值"
                  : "全局默认刷新失败，以上为上次读取的值"}
              </p>
            )}
          </div>
        );
      },
    },
    {
      key: "capabilities",
      header: "上游模型数",
      cell: (upstream) => upstream.models?.length ?? 0,
    },
    ...revisionColumns,
    {
      key: "test",
      header: "最近测试（本次会话）",
      cell: (upstream) => <TestAction key={upstream.updated_at} upstream={upstream} />,
    },
    {
      key: "actions",
      header: "操作",
      cell: (upstream) => (
        <ActionGroup>
          <Button
            variant="secondary"
            onClick={() =>
              void navigate(upstreamDetailPath(upstream.id), {
                state: upstreamDetailSourceState("list"),
              })
            }
          >
            详情
          </Button>
          <Button variant="secondary" onClick={() => onCatalog(upstream)}>
            目录与策略
          </Button>
          <TierAction upstream={upstream} refresh={refresh} />
          <DangerAction
            label="归档"
            title={`归档 ${upstream.name}？`}
            description="归档后该上游从默认列表、路由与核心快照中移除，配置与绑定保留；可在回收站恢复。"
            action={async () => {
              await upstreamsApi.archive(upstream.id);
              await refresh();
            }}
          />
        </ActionGroup>
      ),
    },
  ];
}
