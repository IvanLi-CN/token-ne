import type { UseQueryResult } from "@tanstack/react-query";
import { FieldFailure } from "../../components/field-errors";
import { Button } from "../../components/primitives";
import { ApiError } from "../../lib/api";
import type { Model } from "../models/api";
import { ModelRouteScopePanel } from "../models/routes";
import type { Upstream } from "./api";

/**
 * 保存后的反馈区：字段错误、半成功保存提示、能力版本过期与重新加载入口，
 * 以及该上游自己的模型路由面板。
 */
export function UpstreamSaveNotices({
  error,
  saveFailure,
  reloadNote,
  upstream,
  models,
  onReloadCapabilities,
}: {
  error: unknown;
  saveFailure: { note: string; created: string[] } | null;
  reloadNote: string;
  upstream: Upstream | null;
  models: UseQueryResult<Model[]>;
  onReloadCapabilities: () => void;
}) {
  return (
    <>
      <FieldFailure error={error} />
      {saveFailure && (
        <p role="status" className="text-sm text-[var(--warning)]">
          {saveFailure.note}
          {saveFailure.created.length > 0 &&
            ` ${saveFailure.created.map((modelId) => `「${modelId}」`).join("、")}`}
        </p>
      )}
      {error instanceof ApiError &&
        error.status === 409 &&
        error.code === "core_feature_unavailable" && (
          <p role="alert" className="text-sm text-[var(--warning)]">
            服务中仍有 core 未声明 protocol_conversion。请先把全部 core
            升级到支持协议转换的版本，再启用固定线协议。
          </p>
        )}
      {error instanceof ApiError &&
        error.status === 409 &&
        error.code !== "core_feature_unavailable" &&
        upstream && (
          <div className="grid justify-items-start gap-2">
            <p className="muted">能力版本已过期；重新加载服务器当前内容后再合并草稿。</p>
            <Button variant="secondary" onClick={onReloadCapabilities}>
              重新加载最新能力
            </Button>
          </div>
        )}
      {reloadNote && (
        <p role="status" className="text-sm text-[var(--warning)]">
          {reloadNote}
        </p>
      )}
      {upstream && (
        <ModelRouteScopePanel
          caption={`模型路由（${upstream.name}）`}
          title="模型路由"
          description={`只列出属于 ${upstream.name} 的规则，按列表顺序逐条尝试，第一条命中即生效；未命中时回退全局路由。`}
          scopeUpstreamId={upstream.id}
          models={models.data}
          upstreams={[upstream]}
          embedded
          showPreview
        />
      )}
    </>
  );
}
