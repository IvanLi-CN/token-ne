import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { Button, ErrorState, Input, Spinner, Switch } from "../../components/primitives";
import { Select } from "../../components/select";
import {
  type Feature,
  type FeatureUpdateInput,
  type FeatureValue,
  featuresApi,
} from "../../lib/api";
import { queryKeys } from "../../lib/query-client";
import { errorMessage } from "../models/management";

export function useFeatures() {
  return useQuery({
    queryKey: queryKeys.features,
    queryFn: ({ signal }) => featuresApi.list(signal),
  });
}

export function useFeature(key: string) {
  return useFeatures().data?.find((feature) => feature.key === key);
}

function useFeatureUpdate(feature: Feature, onUpdated?: (feature: Feature) => void) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: FeatureUpdateInput) => featuresApi.update(feature.key, input),
    onSuccess: (value) => {
      client.setQueryData<Feature[]>(queryKeys.features, (current) =>
        current?.map((item) => (item.key === value.key ? value : item)),
      );
      void client.invalidateQueries({ queryKey: queryKeys.features });
      onUpdated?.(value);
    },
  });
}

export function FeatureControl({
  feature,
  onUpdated,
}: {
  feature: Feature;
  onUpdated?: (feature: Feature) => void;
}) {
  if (feature.control.type === "toggle") {
    return <FeatureSwitch feature={feature} onUpdated={onUpdated} />;
  }
  return <TypedFeatureControl feature={feature} onUpdated={onUpdated} />;
}

function TypedFeatureControl({
  feature,
  onUpdated,
}: {
  feature: Feature;
  onUpdated?: (feature: Feature) => void;
}) {
  const [draft, setDraft] = useState(String(feature.value));
  const [confirming, setConfirming] = useState(false);
  const saveRef = useRef<HTMLButtonElement>(null);
  const update = useFeatureUpdate(feature, (value) => {
    setConfirming(false);
    onUpdated?.(value);
  });
  useEffect(() => {
    setDraft(String(feature.value));
  }, [feature.value]);
  const numeric = feature.control.type === "number";
  const parsed = numeric ? Number(draft) : Number.NaN;
  const invalid =
    numeric &&
    (draft.trim() === "" ||
      !Number.isFinite(parsed) ||
      (feature.control.min !== undefined && parsed < feature.control.min) ||
      (feature.control.max !== undefined && parsed > feature.control.max));
  const changed = numeric
    ? parsed !== Number(feature.value) && !invalid
    : draft !== String(feature.value);
  const next: FeatureValue = numeric ? parsed : draft;
  const save = () => {
    if (invalid) return;
    update.reset();
    setConfirming(true);
  };
  const commit = () => {
    if (!changed || update.isPending) return;
    update.mutate({ value: next, expected_revision: feature.revision });
  };
  return (
    <div className="flex flex-wrap items-center gap-3">
      {feature.control.type === "select" ? (
        <Select
          label={feature.name}
          value={draft}
          onValueChange={setDraft}
          options={(feature.control.options ?? []).map((option) => ({
            value: option,
            label: option,
          }))}
        />
      ) : (
        <Input
          type="number"
          aria-label={feature.name}
          value={draft}
          min={feature.control.min}
          max={feature.control.max}
          step="any"
          onChange={(event) => setDraft(event.target.value)}
        />
      )}
      <Button
        ref={saveRef}
        variant="secondary"
        disabled={!changed || update.isPending}
        onClick={save}
      >
        保存
      </Button>
      {invalid ? (
        <span className="field-error text-sm" role="alert">
          请输入有效数字
        </span>
      ) : null}
      <ConfirmDialog
        open={confirming}
        restoreFocusTo={saveRef}
        onOpenChange={(value) => {
          if (!value) {
            setConfirming(false);
            update.reset();
          }
        }}
        title={`保存 ${feature.name}？`}
        description={`将把「${feature.name}」的值从 ${String(feature.value)} 改为 ${String(next)}。此变更会立即生效。`}
        pending={update.isPending}
        error={update.isError ? (errorMessage(update.error) ?? "功能状态保存失败") : undefined}
        confirmLabel="保存"
        onConfirm={commit}
      />
    </div>
  );
}

export function FeatureSwitch({
  feature,
  onUpdated,
}: {
  feature: Feature;
  onUpdated?: (feature: Feature) => void;
}) {
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [next, setNext] = useState<boolean>();
  const update = useFeatureUpdate(feature, (value) => {
    setNext(undefined);
    onUpdated?.(value);
  });
  const enabled = feature.enabled ?? false;
  const enabling = next === true;
  const open = next !== undefined;
  const imageGate = feature.key === "images.generate";
  return (
    <>
      <Switch
        ref={toggleRef}
        checked={enabled}
        label={`${enabled ? "关闭" : "开启"} ${feature.name}`}
        disabled={update.isPending}
        onChange={(value) => {
          update.reset();
          setNext(value);
        }}
      />
      <ConfirmDialog
        open={open}
        restoreFocusTo={toggleRef}
        onOpenChange={(value) => {
          if (!value) {
            setNext(undefined);
            update.reset();
          }
        }}
        title={enabling ? `开启 ${feature.name}？` : `关闭 ${feature.name}？`}
        description={
          enabling
            ? imageGate
              ? "开启后对所有下游 Key 开放 /v1/images/generations 与 /v1/images/edits，并在 /v1/models 中列出已启用的图像模型；在部署存在已启用图像模型时，未声明 images 能力的 core 保持权重 0。"
              : "开启后相关页面会显示该功能的操作区域。此操作不会自动覆盖现有价格、绑定或路由。"
            : imageGate
              ? "关闭后两个图像端点返回 403 feature_disabled，/v1/models 不再返回图像模型；已有图像数据与配置保留。"
              : "关闭只停用该功能的内容与相关端点；已有数据保留，重新开启后恢复。导航、页面和设置入口始终保留。"
        }
        pending={update.isPending}
        error={update.isError ? (errorMessage(update.error) ?? "功能状态保存失败") : undefined}
        confirmLabel={enabling ? "开启" : "关闭"}
        onConfirm={() => {
          if (next !== undefined && !update.isPending) {
            update.mutate({ enabled: next, expected_revision: feature.revision });
          }
        }}
      />
    </>
  );
}

export function FeatureLoading({ label = "正在加载功能状态" }: { label?: string }) {
  return <Spinner label={label} />;
}

export function FeatureError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return <ErrorState message={errorMessage(error) ?? "功能状态加载失败"} onRetry={onRetry} />;
}
