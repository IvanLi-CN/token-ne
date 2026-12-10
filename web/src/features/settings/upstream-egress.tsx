import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button, ErrorState, Spinner, StatusBadge, Switch } from "../../components/primitives";
import { settingsApi } from "../../lib/api";
import { queryKeys } from "../../lib/query-client";
import { errorMessage, FormError } from "../models/management";

const sourceNames: Record<string, string> = {
  database: "数据库",
  environment: "环境变量",
  default: "默认值",
};

/**
 * The relaxed policy is the only switch that lets an upstream use http or a
 * private address. It travels in the signed snapshot, so every serving core
 * must declare the capability before the save is accepted.
 */
export function UpstreamEgressCard() {
  const client = useQueryClient();
  const settings = useQuery({
    queryKey: queryKeys.upstreamEgress,
    queryFn: ({ signal }) => settingsApi.getUpstreamEgress(signal),
  });
  const [draft, setDraft] = useState(false);
  useEffect(() => {
    if (settings.data) setDraft(settings.data.allow_insecure_upstreams);
  }, [settings.data]);
  const save = useMutation({
    mutationFn: (allow: boolean) => settingsApi.updateUpstreamEgress(allow),
    onSuccess: (value) => {
      client.setQueryData(queryKeys.upstreamEgress, value);
      setDraft(value.allow_insecure_upstreams);
      reset.reset();
    },
  });
  const reset = useMutation({
    mutationFn: () => settingsApi.resetUpstreamEgress(),
    onSuccess: (value) => {
      client.setQueryData(queryKeys.upstreamEgress, value);
      setDraft(value.allow_insecure_upstreams);
      save.reset();
    },
  });
  if (settings.isPending) {
    return <Spinner label="正在加载上游连接设置" />;
  }
  if (settings.isError || !settings.data) {
    return (
      <ErrorState
        message={errorMessage(settings.error) ?? "上游连接设置加载失败"}
        onRetry={() => void settings.refetch()}
      />
    );
  }
  const saved = settings.data.allow_insecure_upstreams;
  const source = settings.data.effective_source.allow_insecure_upstreams ?? "default";
  const dirty = draft !== saved;
  return (
    <section className="surface-card" aria-labelledby="upstream-egress">
      <div className="panel-heading">
        <div>
          <h2 id="upstream-egress">上游连接</h2>
          <p className="muted">
            默认只允许 HTTPS 和公网地址。开启后允许 http 与私网、loopback、IPv6 ULA
            上游；link-local、云元数据与 CGNAT 地址仍然拒绝。只影响模型上游，不影响代理订阅抓取。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="section-label">生效来源</span>
          <StatusBadge tone={source === "database" ? "success" : "neutral"}>
            {sourceNames[source] ?? source}
          </StatusBadge>
        </div>
      </div>
      <div className="grid gap-4 px-6 pb-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-2xl">
            <h3 className="font-semibold">允许 HTTP 与私网上游</h3>
            <p className="muted text-sm">
              HTTP 明文会把 API Key 和请求内容暴露给链路上的观察者；只在受信任的网络中开启。
              保存后随下一次配置快照推送到所有核心，5 秒内生效。
            </p>
          </div>
          <div className="flex items-center gap-3">
            <span className="muted text-sm">{draft ? "已开启" : "已关闭"}</span>
            <Switch
              checked={draft}
              disabled={save.isPending || reset.isPending}
              label="允许 HTTP 与私网上游"
              onChange={(next) => {
                setDraft(next);
                save.reset();
                reset.reset();
              }}
            />
          </div>
        </div>
        {draft && (
          <p role="status" className="text-sm text-[var(--warning)]">
            开启后，指向 http 或私网地址的上游可以保存并参与路由；关闭前必须先把这些上游改为 HTTPS
            公网地址或归档。
          </p>
        )}
        <FormError error={save.error} />
        <FormError error={reset.error} />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="muted text-xs">
            关闭时如果仍有使用 http 或私网地址的上游，保存会失败并列出这些上游。
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {source === "database" && (
              <Button
                type="button"
                variant="secondary"
                disabled={save.isPending || reset.isPending}
                onClick={() => {
                  save.reset();
                  reset.mutate();
                }}
              >
                {reset.isPending ? "恢复中…" : "恢复部署默认值"}
              </Button>
            )}
            <Button
              type="button"
              disabled={!dirty || save.isPending || reset.isPending}
              onClick={() => {
                reset.reset();
                save.mutate(draft);
              }}
            >
              {save.isPending ? "保存中…" : "保存上游连接策略"}
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
