import { HUB_SUPPORTED_VERSION } from "../userscript/metadata";

export interface HubCompatibility {
  version: string | null;
  supported: boolean;
  writeAllowed: boolean;
  label: string;
  reason: string | null;
}

/**
 * HUB is a private deployment. Only the observed 0.9.x surface is pinned; any
 * other version keeps the market read-only and blocks Key/upstream writes.
 */
export function checkHubCompatibility(version: string | null | undefined): HubCompatibility {
  if (!version) {
    return {
      version: null,
      supported: false,
      writeAllowed: false,
      label: "未知",
      reason: "无法读取 HUB 版本：只允许浏览市场，写入已阻止。请检查 HUB 可用性后重试。",
    };
  }
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(version.trim());
  if (!match) {
    return {
      version,
      supported: false,
      writeAllowed: false,
      label: `${version}（无法解析）`,
      reason: `HUB 版本 ${version} 无法解析；脚本仅支持 ${HUB_SUPPORTED_VERSION}，写入已阻止。`,
    };
  }
  const major = Number.parseInt(match[1] ?? "", 10);
  const minor = Number.parseInt(match[2] ?? "", 10);
  const supported = major === 0 && minor === 9;
  return {
    version,
    supported,
    writeAllowed: supported,
    label: supported ? `${version}（已支持）` : `${version}（未验证）`,
    reason: supported
      ? null
      : `HUB ${version} 未经验证；脚本仅固定 ${HUB_SUPPORTED_VERSION} 的 GraphQL 与市场字段，写入已阻止。请升级 HUB Companion 或使用兼容 HUB。`,
  };
}
