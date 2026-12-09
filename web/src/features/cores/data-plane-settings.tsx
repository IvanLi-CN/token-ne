import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { Button, ErrorState, Spinner, StatusBadge, Switch } from "../../components/primitives";
import { SegmentedControl, SegmentedField } from "../../components/segmented";
import {
  compressionAlgorithmText,
  compressionLevelText,
  requestCompressionAlgorithms,
  requestCompressionLevels,
} from "../../lib/compression";
import { queryKeys } from "../../lib/query-client";
import { coreError } from "./actions";
import { AffinityPreferencesSection } from "./affinity-preferences";
import { coresApi, coresPolling, type DataPlaneSettings } from "./api";

const compressionAlgorithmChoices: Record<
  DataPlaneSettings["default_request_compression_algorithm"],
  string
> = {
  follow: "跟随",
  identity: "不压缩",
  gzip: "gzip",
  deflate: "deflate",
  zstd: "zstd",
};

const compressionLevelChoices: Record<
  DataPlaneSettings["default_request_compression_level"],
  string
> = {
  fast: "快",
  balanced: "均衡",
  best: "最优",
};

// Data-plane switches change request handling for every core on its next
// snapshot pull. Turning them off needs an explicit confirmation because the
// consequences (missing token and cost facts) are silent afterwards.
export function DataPlaneSettingsCard() {
  const [confirming, setConfirming] = useState(false);
  const [affinityPending, setAffinityPending] = useState(false);
  const [receipt, setReceipt] = useState("");
  // null 表示跟随已保存设置；有草稿时开关保存的仍是已保存的压缩默认值。
  const [draft, setDraft] = useState<Pick<
    DataPlaneSettings,
    "default_request_compression_algorithm" | "default_request_compression_level"
  > | null>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: queryKeys.dataPlane,
    queryFn: ({ signal }) => coresApi.dataPlane(signal),
    ...coresPolling,
  });
  const saved = settings.data;
  const applyResult = (result: DataPlaneSettings) => {
    setConfirming(false);
    queryClient.setQueryData(queryKeys.dataPlane, result);
  };
  const updateSwitch = useMutation({
    mutationFn: coresApi.saveDataPlane,
    onSuccess: (result) => {
      applyResult(result);
      setReceipt(result.stream_usage_injection ? "已开启流式 usage 注入" : "已关闭流式 usage 注入");
    },
  });
  const updateDefaults = useMutation({
    mutationFn: coresApi.saveDataPlane,
    onSuccess: (result) => {
      applyResult(result);
      setDraft(null);
      setReceipt(
        `已保存请求压缩默认值：${compressionAlgorithmText(result.default_request_compression_algorithm)} + ${compressionLevelText(result.default_request_compression_level)}`,
      );
    },
  });
  const busy = updateSwitch.isPending || updateDefaults.isPending || affinityPending;
  const algorithm =
    draft?.default_request_compression_algorithm ?? saved?.default_request_compression_algorithm;
  const level =
    draft?.default_request_compression_level ?? saved?.default_request_compression_level;
  const defaultsDirty =
    saved !== undefined &&
    ((algorithm !== undefined && algorithm !== saved.default_request_compression_algorithm) ||
      (level !== undefined && level !== saved.default_request_compression_level));

  const enabled = saved?.stream_usage_injection;
  function saveSwitch(next: boolean) {
    if (!saved) return;
    setReceipt("");
    updateDefaults.reset();
    updateSwitch.mutate({ stream_usage_injection: next });
  }
  function saveDefaults() {
    if (!saved || algorithm === undefined || level === undefined) return;
    setReceipt("");
    updateSwitch.reset();
    updateDefaults.mutate({
      stream_usage_injection: saved.stream_usage_injection,
      default_request_compression_algorithm: algorithm,
      default_request_compression_level: level,
    });
  }
  return (
    <section className="surface-card anchor-card" aria-labelledby="data-plane-settings">
      <div className="panel-heading">
        <div>
          <h2 id="data-plane-settings">数据面设置</h2>
          <p className="muted">随下一次配置快照推送到所有核心，5 秒内生效。</p>
        </div>
        {settings.isSuccess && (
          <StatusBadge tone={enabled ? "success" : "warning"}>
            {enabled ? "注入已开启" : "注入已关闭"}
          </StatusBadge>
        )}
      </div>
      <div className="space-y-4 px-4 pb-6 sm:px-6">
        {settings.isPending ? (
          <Spinner label="正在加载数据面设置" />
        ) : settings.isError ? (
          <ErrorState message={coreError(settings.error)} onRetry={() => void settings.refetch()} />
        ) : (
          <>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="max-w-2xl">
                <h3 className="font-semibold">流式 usage 注入</h3>
                <p className="muted text-sm">
                  开启时核心为流式 chat.completions 追加
                  <code> stream_options.include_usage: true</code>
                  （客户端已设置时保持原值），以便统计 token 与费用。关闭后该字段不再由网关添加。
                </p>
              </div>
              <div className="flex items-center gap-3">
                <span className="muted text-sm">{enabled ? "已开启" : "已关闭"}</span>
                <Switch
                  ref={toggleRef}
                  checked={enabled ?? false}
                  disabled={busy}
                  label="流式 usage 注入"
                  onChange={(next) => {
                    setReceipt("");
                    if (next) saveSwitch(true);
                    else {
                      updateSwitch.reset();
                      setConfirming(true);
                    }
                  }}
                />
              </div>
            </div>
            <div className="border-t border-[var(--border-quiet)] pt-4">
              <div className="max-w-2xl">
                <h3 className="font-semibold">请求压缩默认值</h3>
                <p className="muted text-sm">
                  上游未覆盖时继承这里的默认策略。修改后随下一次配置快照推送到所有核心；上游的
                  override 优先于此处。
                </p>
              </div>
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <SegmentedField
                  label="默认请求压缩算法"
                  hint="默认 identity：请求体以未压缩形式发往上游。"
                >
                  <SegmentedControl
                    label="默认请求压缩算法"
                    value={algorithm ?? ""}
                    disabled={busy}
                    options={requestCompressionAlgorithms.map((value) => ({
                      value,
                      label: compressionAlgorithmChoices[value],
                    }))}
                    onChange={(next) => {
                      if (!saved) return;
                      setReceipt("");
                      setDraft({
                        default_request_compression_algorithm:
                          next as DataPlaneSettings["default_request_compression_algorithm"],
                        default_request_compression_level:
                          level ?? saved.default_request_compression_level,
                      });
                    }}
                  />
                </SegmentedField>
                <SegmentedField
                  label="默认压缩级别"
                  hint="只作用于重新编码；identity 与 passthrough 不使用。"
                >
                  <SegmentedControl
                    label="默认压缩级别"
                    value={level ?? ""}
                    disabled={busy}
                    options={requestCompressionLevels.map((value) => ({
                      value,
                      label: compressionLevelChoices[value],
                    }))}
                    onChange={(next) => {
                      if (!saved) return;
                      setReceipt("");
                      setDraft({
                        default_request_compression_algorithm:
                          algorithm ?? saved.default_request_compression_algorithm,
                        default_request_compression_level:
                          next as DataPlaneSettings["default_request_compression_level"],
                      });
                    }}
                  />
                </SegmentedField>
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <Button
                  variant="secondary"
                  className="rounded-xl"
                  disabled={!defaultsDirty || busy}
                  onClick={saveDefaults}
                >
                  {updateDefaults.isPending ? "保存中…" : "保存压缩默认值"}
                </Button>
                <p className="muted text-xs">
                  当前生效：
                  {`${compressionAlgorithmText(saved?.default_request_compression_algorithm)} + ${compressionLevelText(saved?.default_request_compression_level)}`}
                </p>
              </div>
            </div>
          </>
        )}
        <section
          id="affinity-preferences"
          className="anchor-card border-t border-[var(--border-quiet)] pt-4"
          aria-label="亲和档位偏好"
        >
          {settings.isPending ? (
            <Spinner label="正在加载亲和偏好" />
          ) : settings.isError ? (
            <p className="muted text-sm">亲和偏好加载失败</p>
          ) : saved ? (
            <AffinityPreferencesSection
              saved={saved}
              busy={busy}
              onPendingChange={setAffinityPending}
            />
          ) : null}
        </section>
        {(updateSwitch.isError || updateDefaults.isError) && (
          <p role="alert" className="field-error">
            {coreError(updateDefaults.error ?? updateSwitch.error ?? new Error("保存失败"))}
          </p>
        )}
        {receipt && <p className="muted text-xs">{receipt}</p>}
      </div>
      <ConfirmDialog
        open={confirming}
        restoreFocusTo={toggleRef}
        onOpenChange={(next) => {
          setConfirming(next);
          if (!next) updateSwitch.reset();
        }}
        title="关闭流式 usage 注入？"
        description="关闭后核心不再为流式 chat.completions 追加 stream_options.include_usage。客户端未主动要求时，上游通常不返回 usage，这批请求的 token 与费用将记为空值；开启状态下该字段由核心自动补齐。"
        confirmLabel="确认关闭"
        pending={updateSwitch.isPending}
        error={updateSwitch.isError ? coreError(updateSwitch.error) : undefined}
        onConfirm={() => saveSwitch(false)}
      />
    </section>
  );
}
