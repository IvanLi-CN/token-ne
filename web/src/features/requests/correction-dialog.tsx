import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { Button, Input } from "../../components/primitives";
import { SearchSelect } from "../../components/search-select";
import type { Model } from "../models/api";
import { RecalcBatchProgress } from "../prices/recalc-progress";
import { type ModelAttributionCorrectionApplyResult, requestsApi } from "./api";

export function CorrectionDialog({
  open,
  onOpenChange,
  eventIDs,
  models,
  onApplied,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  eventIDs: string[];
  models: Model[];
  onApplied: (result: ModelAttributionCorrectionApplyResult) => void;
}) {
  const [modelID, setModelID] = useState("");
  const [reason, setReason] = useState("");
  const [applied, setApplied] = useState<ModelAttributionCorrectionApplyResult>();
  const navigate = useNavigate();
  useEffect(() => {
    if (!open) {
      setModelID("");
      setReason("");
      setApplied(undefined);
    }
  }, [open]);
  const preview = useQuery({
    queryKey: ["usage", "model-attribution-corrections", "preview", eventIDs, modelID],
    queryFn: ({ signal }) => requestsApi.previewCorrection(eventIDs, modelID, signal),
    enabled: open && eventIDs.length > 0 && modelID !== "",
    retry: false,
  });
  const apply = useMutation({
    mutationFn: () => requestsApi.applyCorrection(eventIDs, modelID, reason),
    onSuccess: (result) => {
      onApplied(result);
      setApplied(result);
    },
  });
  const data = preview.data;
  const error = apply.isError
    ? apply.error instanceof Error
      ? apply.error.message
      : "操作失败，请重试。"
    : preview.isError
      ? preview.error instanceof Error
        ? preview.error.message
        : "无法预览影响范围。"
      : undefined;
  const confirmDisabled =
    !modelID ||
    reason.trim() === "" ||
    preview.isPending ||
    preview.isError ||
    (data?.updated ?? 0) === 0;
  if (applied) {
    const recalcBatchID = applied.recalc_batch_id;
    return (
      <ConfirmDialog
        open={open}
        onOpenChange={(next) => {
          if (!next) onOpenChange(false);
        }}
        title="费用重算"
        description={`${applied.updated} 条记录的模型归属已更正；费用重算已交给后台任务，可以关闭对话框继续运行。`}
        onConfirm={() => onOpenChange(false)}
        actions={
          <>
            <Button variant="secondary" onClick={() => onOpenChange(false)}>
              后台运行
            </Button>
            {recalcBatchID && (
              <Button
                onClick={() => {
                  onOpenChange(false);
                  navigate(`/system/tasks/recalc/${encodeURIComponent(recalcBatchID)}`);
                }}
              >
                查看任务详情
              </Button>
            )}
          </>
        }
      >
        {recalcBatchID ? (
          <RecalcBatchProgress batchId={recalcBatchID} />
        ) : (
          <p className="muted text-sm">重算任务已提交。</p>
        )}
      </ConfirmDialog>
    );
  }
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!apply.isPending) onOpenChange(next);
      }}
      title="更正模型归属"
      description={`将选中的 ${eventIDs.length} 条请求记录改为目标系统模型；费用会按事件时点的价格重算，原值保留在审计记录中。`}
      confirmLabel="确认更正"
      pending={apply.isPending}
      confirmDisabled={confirmDisabled}
      error={error}
      onConfirm={() => apply.mutate()}
    >
      <div className="space-y-4">
        <label className="grid gap-1 text-xs" htmlFor="correction-target-model">
          目标系统模型
          <SearchSelect
            id="correction-target-model"
            label="目标系统模型"
            value={modelID}
            onChange={setModelID}
            placeholder="搜索系统模型"
            options={models.map((model) => ({
              value: model.model_id,
              label: `${model.model_id}${model.enabled ? "" : "（停用）"}`,
            }))}
          />
        </label>
        <label className="grid gap-1 text-xs" htmlFor="correction-reason">
          更正原因
          <Input
            id="correction-reason"
            value={reason}
            maxLength={500}
            placeholder="例如：上游模型绑定的系统模型配置错误"
            onChange={(event) => setReason(event.currentTarget.value)}
          />
        </label>
        {preview.isPending ? (
          <p className="muted text-xs">正在预览影响范围…</p>
        ) : data ? (
          <div className="rounded-md border border-[var(--border-quiet)] p-3 text-xs">
            <p>
              已选 {data.selected} 条；将更新 {data.updated} 条；已是目标 {data.no_op} 条。
            </p>
            {data.unknown_cost > 0 && (
              <p className="mt-1 text-[var(--warning)]">
                其中 {data.unknown_cost} 条在事件时点没有可用价格，费用将变为未知（null）。
              </p>
            )}
            {data.updated === 0 && <p className="mt-1 muted">所选记录都已使用目标模型。</p>}
          </div>
        ) : null}
      </div>
    </ConfirmDialog>
  );
}
