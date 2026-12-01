import { normalizeOrigin } from "./metadata";

export const SCRIPT_VERSION: string = __SCRIPT_VERSION__;
export const BUILD_TOKENNE_ORIGIN: string = __TOKENNE_ORIGIN__;

export function buildOrigin(): string {
  const origin = normalizeOrigin(BUILD_TOKENNE_ORIGIN);
  if (!origin) {
    throw new Error(`构建时注入的 token-ne origin 无效：${BUILD_TOKENNE_ORIGIN}`);
  }
  return origin;
}
