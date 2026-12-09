import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button, StatusBadge } from "../../components/primitives";
import { TokenThresholdSlider } from "../../components/token-threshold-slider";
import { queryKeys } from "../../lib/query-client";
import { coreError } from "./actions";
import { coresApi, type DataPlaneSettings } from "./api";

/**
 * Advanced tier-handover thresholds. The values are observed context tokens of
 * the last complete success, not the current request size.
 */
export function AffinityPreferencesSection({
  saved,
  busy,
  onPendingChange,
}: {
  saved: DataPlaneSettings;
  busy: boolean;
  onPendingChange: (pending: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [lastResort, setLastResort] = useState(saved.affinity_last_resort_max_context_tokens);
  const [standard, setStandard] = useState(saved.affinity_standard_max_context_tokens);
  const [receipt, setReceipt] = useState("");
  useEffect(() => {
    setLastResort(saved.affinity_last_resort_max_context_tokens);
    setStandard(saved.affinity_standard_max_context_tokens);
  }, [saved.affinity_last_resort_max_context_tokens, saved.affinity_standard_max_context_tokens]);
  const save = useMutation({
    mutationFn: () =>
      coresApi.saveDataPlane({
        stream_usage_injection: saved.stream_usage_injection,
        affinity_last_resort_max_context_tokens: lastResort,
        affinity_standard_max_context_tokens: standard,
      }),
    onSuccess: (result) => {
      queryClient.setQueryData(queryKeys.dataPlane, result);
      setLastResort(result.affinity_last_resort_max_context_tokens);
      setStandard(result.affinity_standard_max_context_tokens);
      setReceipt("已保存亲和档位偏好");
    },
    onSettled: () => onPendingChange(false),
  });
  const dirty =
    lastResort !== saved.affinity_last_resort_max_context_tokens ||
    standard !== saved.affinity_standard_max_context_tokens;
  return (
    <section id="affinity-preferences" aria-labelledby="affinity-preferences-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-2xl">
          <div className="flex flex-wrap items-center gap-2">
            <h3 id="affinity-preferences-title" className="font-semibold">
              亲和档位偏好
            </h3>
            <StatusBadge tone="neutral">高级</StatusBadge>
          </div>
          <p className="muted text-sm">
            上下文取该会话最近一次完整成功请求的 <code>input_tokens</code>
            ；只影响自动精确绑定，手动绑定、禁入与关闭不受影响。
          </p>
        </div>
        <Button
          variant="secondary"
          disabled={!dirty || busy || save.isPending}
          onClick={() => {
            setReceipt("");
            onPendingChange(true);
            save.mutate();
          }}
        >
          {save.isPending ? "保存中…" : "保存亲和偏好"}
        </Button>
      </div>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <TokenThresholdSlider
          id="affinity-last-resort-threshold"
          label="兜底 → 普通/主力"
          hint="不超过此值时，自动兜底绑定让位给普通或主力；超过则保持兜底以保护 prompt cache。"
          value={lastResort}
          onChange={setLastResort}
          disabled={busy || save.isPending}
        />
        <TokenThresholdSlider
          id="affinity-standard-threshold"
          label="普通 → 主力"
          hint="不超过此值时，自动普通绑定升级到主力；超过则保持普通。"
          value={standard}
          onChange={setStandard}
          disabled={busy || save.isPending}
        />
      </div>
      {save.isError && (
        <p role="alert" className="field-error">
          {coreError(save.error)}
        </p>
      )}
      {receipt && <p className="muted text-xs">{receipt}</p>}
      <p className="muted text-xs">
        观测缺失或旧绑定没有 token 记录时，保持功能引入前的行为：兜底仍让位、普通不升级。
      </p>
    </section>
  );
}
