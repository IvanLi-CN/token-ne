import { useEffect, useRef, useState } from "react";
import { errorMessage } from "../models/management";
import { type Upstream, upstreamsApi } from "./api";
import type { ModelFetchState } from "./binding-editor";

export type UpstreamModelToast = { tone: "loading" | "success"; message: string };

/**
 * 上游自身的 `GET /v1/models` 结果仅留在当前编辑表单状态里。密钥只写不读，编辑态输入框
 * 恒为空；带上 upstream_id 让服务端复用已保存的密钥。
 */
export function useUpstreamModelFetch(upstream: Upstream | null, initialFetch?: ModelFetchState) {
  const [fetchState, setFetchState] = useState<ModelFetchState>(initialFetch ?? { status: "idle" });
  const [toast, setToast] = useState<UpstreamModelToast | null>(null);
  // Bumping this on every input edit makes an in-flight answer stale, so a
  // response for the old address cannot populate the new one.
  const fetchRequest = useRef(0);
  useEffect(() => {
    if (!toast || toast.tone === "loading") return;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

  function invalidateFetch() {
    fetchRequest.current += 1;
    setFetchState({ status: "idle" });
    setToast(null);
  }

  async function fetchUpstreamModels(form: HTMLFormElement) {
    const data = new FormData(form);
    const base = String(data.get("base_url") ?? "").trim();
    if (!base) {
      setFetchState({ status: "error", message: "请先填写 Base URL，再获取模型列表。" });
      setToast(null);
      (form.elements.namedItem("base_url") as HTMLInputElement | null)?.focus();
      return;
    }
    const request = ++fetchRequest.current;
    setFetchState({ status: "loading" });
    setToast({ tone: "loading", message: "正在获取模型列表…" });
    try {
      const result = await upstreamsApi.fetchModels({
        base_url: base,
        auth_style: data.get("auth_style") === "api_key" ? "api_key" : "bearer",
        api_key: String(data.get("api_key") ?? "") || null,
        ...(upstream ? { upstream_id: upstream.id } : {}),
      });
      if (request !== fetchRequest.current) return;
      setFetchState({ status: "success", models: result.data, at: Date.now() });
      setToast({ tone: "success", message: `获取成功，共 ${result.data.length} 个模型` });
    } catch (failure) {
      if (request !== fetchRequest.current) return;
      setFetchState({
        status: "error",
        message: errorMessage(failure) ?? "获取模型列表失败。",
      });
      setToast(null);
    }
  }

  return { fetchState, toast, invalidateFetch, fetchUpstreamModels };
}
