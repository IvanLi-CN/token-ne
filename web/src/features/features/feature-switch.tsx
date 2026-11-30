import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ConfirmDialog } from "../../components/confirm-dialog";
import { ErrorState, Spinner, Switch } from "../../components/primitives";
import { type Feature, featuresApi } from "../../lib/api";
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

export function FeatureSwitch({
  feature,
  onUpdated,
}: {
  feature: Feature;
  onUpdated?: (feature: Feature) => void;
}) {
  const client = useQueryClient();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [next, setNext] = useState<boolean>();
  const update = useMutation({
    mutationFn: (enabled: boolean) =>
      featuresApi.update(feature.key, { enabled, expected_revision: feature.revision }),
    onSuccess: (value) => {
      client.setQueryData<Feature[]>(queryKeys.features, (current) =>
        current?.map((item) => (item.key === value.key ? value : item)),
      );
      void client.invalidateQueries({ queryKey: queryKeys.features });
      setNext(undefined);
      onUpdated?.(value);
    },
  });
  const enabling = next === true;
  const open = next !== undefined;
  return (
    <>
      <Switch
        ref={toggleRef}
        checked={feature.enabled}
        label={`${feature.enabled ? "关闭" : "开启"} ${feature.name}`}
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
            ? "开启后相关页面会显示该功能的操作区域。此操作不会自动覆盖现有价格、绑定或路由。"
            : "关闭只停用该功能的内容与相关端点；已有数据保留，重新开启后恢复。导航、页面和设置入口始终保留。"
        }
        pending={update.isPending}
        error={update.isError ? (errorMessage(update.error) ?? "功能状态保存失败") : undefined}
        confirmLabel={enabling ? "开启" : "关闭"}
        onConfirm={() => {
          if (next !== undefined && !update.isPending) update.mutate(next);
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
