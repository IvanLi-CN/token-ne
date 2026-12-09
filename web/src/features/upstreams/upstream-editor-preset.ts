import { useState } from "react";
import type { ProviderPreset, Upstream, UpstreamDraft, WireProtocol } from "./api";

/** 比较 Base URL 时忽略首尾空白、末尾 `/` 与末尾完整 `/v1` 段。 */
export function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, "").replace(/\/v1$/, "").replace(/\/+$/, "");
}

/**
 * 上游编辑器的预设相关状态：Base URL、认证、线协议、兼容覆盖与逐字段 Edited
 * state。预设只写空值或未编辑字段；非空初始值（已保存上游、草稿）受保护。
 */
export function useProviderPresetState({
  upstream,
  draft,
}: {
  upstream: Upstream | null;
  draft?: UpstreamDraft;
}) {
  const [providerPreset, setProviderPreset] = useState(upstream?.provider_preset ?? "");
  const [baseUrl, setBaseUrl] = useState(() => upstream?.base_url ?? draft?.base_url ?? "");
  const [authStyle, setAuthStyle] = useState<"bearer" | "api_key">(
    upstream?.auth_style ?? "bearer",
  );
  const [wireProtocol, setWireProtocol] = useState<WireProtocol | "">(
    upstream?.wire_protocol ?? draft?.wire_protocol ?? "",
  );
  const [compatibilityText, setCompatibilityText] = useState(() =>
    upstream?.compatibility ? JSON.stringify(upstream.compatibility, null, 2) : "",
  );
  const [replaceNote, setReplaceNote] = useState("");
  const [edited, setEdited] = useState(() => ({
    base_url: (upstream?.base_url ?? draft?.base_url ?? "").trim() !== "",
    auth_style: Boolean(upstream?.auth_style),
    wire_protocol: (upstream?.wire_protocol ?? draft?.wire_protocol ?? "") !== "",
    compatibility: Boolean(upstream?.compatibility),
  }));

  function changeBaseUrl(next: string) {
    setBaseUrl(next);
    setEdited((current) => ({ ...current, base_url: true }));
    setReplaceNote("");
  }

  function changeWireProtocol(next: WireProtocol | "") {
    setWireProtocol(next);
    setEdited((current) => ({ ...current, wire_protocol: true }));
  }

  function changeCompatibility(next: string) {
    setCompatibilityText(next);
    setEdited((current) => ({ ...current, compatibility: true }));
  }

  /** 选中预设后立即应用；“自定义”只清除关联，不修改任何字段值。 */
  function selectPreset(next: string, presets: ProviderPreset[]) {
    setProviderPreset(next);
    setReplaceNote("");
    const preset = presets.find((candidate) => candidate.id === next);
    if (!preset) return;
    const nextEdited = { ...edited };
    if (!edited.base_url || baseUrl.trim() === "") {
      setBaseUrl(preset.base_url);
      nextEdited.base_url = false;
    }
    if (!edited.auth_style) {
      setAuthStyle(preset.auth_style);
      nextEdited.auth_style = false;
    }
    if (!edited.wire_protocol || wireProtocol === "") {
      setWireProtocol(preset.wire_protocol ?? "");
      nextEdited.wire_protocol = false;
    }
    if (!edited.compatibility || compatibilityText.trim() === "") {
      setCompatibilityText(
        preset.compatibility ? JSON.stringify(preset.compatibility, null, 2) : "",
      );
      nextEdited.compatibility = false;
    }
    setEdited(nextEdited);
  }

  /** 地址替换动作：写入预设值、清除 Edited state，并由 aria-live 区域播报。 */
  function replaceWithPreset(preset: ProviderPreset) {
    setBaseUrl(preset.base_url);
    setEdited((current) => ({ ...current, base_url: false }));
    setReplaceNote(`已替换为预设地址：${preset.base_url}`);
  }

  /** 已编辑且不会被本次预设覆盖的字段，用于“已编辑字段不会被覆盖”提示。 */
  function preservedFields(preset: ProviderPreset): string[] {
    return [
      ...(edited.base_url && baseUrl.trim() !== "" ? ["Base URL"] : []),
      ...(edited.auth_style ? ["认证方式"] : []),
      ...(edited.wire_protocol && wireProtocol !== "" ? ["线协议"] : []),
      ...(edited.compatibility && compatibilityText.trim() !== "" ? ["兼容覆盖"] : []),
    ].filter((field) => {
      // 值已经与预设一致时无需提示“被保留”。
      switch (field) {
        case "Base URL":
          return normalizeBaseUrl(baseUrl) !== normalizeBaseUrl(preset.base_url);
        case "认证方式":
          return authStyle !== preset.auth_style;
        case "线协议":
          return wireProtocol !== (preset.wire_protocol ?? "");
        default:
          return (
            compatibilityText.trim() !==
            (preset.compatibility ? JSON.stringify(preset.compatibility, null, 2) : "")
          );
      }
    });
  }

  return {
    providerPreset,
    baseUrl,
    authStyle,
    wireProtocol,
    compatibilityText,
    replaceNote,
    changeBaseUrl,
    changeWireProtocol,
    changeCompatibility,
    selectPreset,
    replaceWithPreset,
    preservedFields,
  };
}
