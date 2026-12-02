/**
 * HUB marketplace click hijack. The marketplace button creates a HUB LLM Key
 * outside token-ne, so a capture-phase listener replaces that action with the
 * Companion flow and fails closed when the card metadata cannot be identified.
 */
import { toCompanionError } from "../core/errors";
import type { HubListing } from "../core/market";
import { sanitizeDisplayText } from "../core/schemas";
import type { CompanionRuntime, PanelTab } from "./app";
import { normalizeOrigin } from "./metadata";

const CREATE_KEY_SELECTOR = 'button[data-tour="marketplace-channel-create-key"]';

interface FiberLike {
  memoizedProps?: unknown;
  pendingProps?: unknown;
  return?: FiberLike | null;
}

type Rec = Record<string, unknown>;

export interface HijackProblem {
  message: string;
  recovery: string | null;
  tab: PanelTab;
}

function asRecord(value: unknown): Rec | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : null;
}

function asText(value: unknown): string | null {
  if (typeof value === "string") {
    const text = sanitizeDisplayText(value);
    return text.length > 0 ? text : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const items = value.map(asText).filter((item): item is string => item !== null);
  return items.length > 0 ? [...new Set(items)] : null;
}

function normalizeSuccessRate(value: unknown): number | null {
  const raw = asNumber(value);
  if (raw === null || raw < 0) return null;
  const percent = raw <= 1 ? raw * 100 : raw;
  if (percent > 100) return null;
  return Math.round(percent * 10) / 10;
}

/** `null` means HUB did not expose a complete price, never "free". */
function freeFromPrices(channel: Rec, modelId: string | null): boolean | null {
  if (!modelId || !Array.isArray(channel.channelModelPrices)) return null;
  const multipliers: number[] = [];
  for (const entry of channel.channelModelPrices) {
    const record = asRecord(entry);
    if (!record || asText(record.modelID) !== modelId) continue;
    const price = asRecord(record.price);
    if (!price || !Array.isArray(price.items)) return null;
    for (const item of price.items) {
      const itemRecord = asRecord(item);
      const multiplier = asNumber(itemRecord?.multiplier);
      if (multiplier === null) return null;
      multipliers.push(multiplier);
    }
  }
  if (multipliers.length === 0) return null;
  return multipliers.every((value) => value === 0);
}

/**
 * Convert the HUB provider card props into the same listing shape used by the
 * market API. The card is model-scoped, so the profile target is that model.
 */
export function listingFromProvider(input: unknown): HubListing | null {
  const props = asRecord(input);
  if (!props) return null;
  const provider = asRecord(props.provider) ?? props;
  const channel = asRecord(provider.channel) ?? asRecord(props.channel);
  if (!channel) return null;
  const id = asText(channel.id);
  const name = asText(channel.name);
  if (!id || !name) return null;

  const modelId =
    asText(provider.modelID) ??
    asText(provider.modelId) ??
    asText(props.modelID) ??
    asText(props.modelId);
  const supported = asStringList(channel.supportedModels);
  // A provider card carries one target model; a channel card may expose several
  // supported models, which the setup screen asks the user to narrow down.
  const models = modelId ? [modelId] : supported;
  const health = asRecord(provider.healthStats) ?? asRecord(props.healthStats);

  return {
    id,
    name,
    models,
    free: freeFromPrices(channel, modelId),
    priceSummary: null,
    priceValue: null,
    successRate: normalizeSuccessRate(health?.successRate),
    clientRestrictions: null,
    channelIds: [id],
  };
}

/** Firefox exposes page expandos only through the Xray waiver. */
function rawPageObject(element: Element): object {
  try {
    if ("wrappedJSObject" in element) {
      const wrapped = element.wrappedJSObject;
      if (typeof wrapped === "object" && wrapped !== null) return wrapped;
    }
  } catch {
    // Chrome has no Xray waiver and some pages define a throwing accessor.
  }
  return element;
}

function fiberOf(element: Element): FiberLike | null {
  const raw = rawPageObject(element);
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (!key.startsWith("__reactFiber$") && !key.startsWith("__reactInternalInstance$")) continue;
    const value = Reflect.get(raw, key);
    return asRecord(value) as FiberLike | null;
  }
  return null;
}

function providerPropsFromFiber(button: Element): unknown | null {
  let fiber = fiberOf(button);
  let channelFallback: unknown | null = null;
  for (let depth = 0; fiber && depth < 20; depth += 1) {
    const props = asRecord(fiber.memoizedProps) ?? asRecord(fiber.pendingProps);
    if (props) {
      const provider = asRecord(props.provider);
      if (provider && asRecord(provider.channel)) return provider;
      const channel = asRecord(props.channel);
      if (channel && channelFallback === null) {
        channelFallback = {
          channel,
          modelID: props.modelID ?? props.modelId,
          healthStats: props.healthStats,
        };
      }
    }
    fiber = fiber.return ?? null;
  }
  return channelFallback;
}

export function listingFromCreateButton(button: Element): HubListing | null {
  return listingFromProvider(providerPropsFromFiber(button));
}

/** Synchronous preflight; it must not create a HUB Key when token-ne is absent. */
export function hijackConfigProblem(runtime: CompanionRuntime): HijackProblem | null {
  const session = runtime.session();
  if (session.status === "missing" || session.status === "expired") {
    return {
      message: "HUB 登录会话缺失或已过期，无法创建 HUB LLM Key。",
      recovery: "请在 hub.linux.do 重新登录后刷新页面，再重试。",
      tab: "market",
    };
  }
  if (!normalizeOrigin(runtime.settings.getOrigin())) {
    return {
      message: "token-ne origin 未配置或无效，无法创建上游。",
      recovery: "打开 HUB Companion → Settings，填写完整的 http(s) token-ne origin。",
      tab: "settings",
    };
  }
  if (!runtime.settings.getSystemApiKey()?.trim()) {
    return {
      message: "未配置 token-ne System API Key，已阻止创建 HUB LLM Key。",
      recovery:
        "在 token-ne 的「系统 → 系统 API Key」创建具备 upstreams:write、upstreams:read、models:fetch 的 Key，然后在 HUB Companion → Settings 粘贴并保存。",
      tab: "settings",
    };
  }
  const status = runtime.status.get();
  if (status.version !== null && !status.compatibility.writeAllowed) {
    return {
      message: status.compatibility.reason ?? "当前 HUB 版本不支持写入，已阻止创建 HUB LLM Key。",
      recovery: "请更新 HUB Companion，或等待支持当前 HUB 版本的脚本。",
      tab: "market",
    };
  }
  return null;
}

function showProblem(runtime: CompanionRuntime, problem: HijackProblem): void {
  runtime.hijack.showProblem(problem.message, problem.recovery, problem.tab);
}

export function installHubCreateKeyHijack(runtime: CompanionRuntime): () => void {
  const guard = "__tokenNeHubCreateKeyHijackInstalled";
  const doc = document as Document & Record<string, unknown>;
  if (doc[guard]) return () => undefined;
  try {
    Object.defineProperty(doc, guard, { value: true });
  } catch {
    // A locked document only prevents duplicate installation, not the handler.
  }

  const onClick = (event: MouseEvent): void => {
    if (event.button !== 0) return;
    const target = event.target;
    if (!target || typeof (target as Element).closest !== "function") return;
    const button = (target as Element).closest<Element>(CREATE_KEY_SELECTOR);
    if (!button) return;

    // Capture phase runs before HUB's React handler; never let the native action
    // create an unassociated HUB LLM Key while we explain a local problem.
    event.preventDefault();
    event.stopImmediatePropagation();

    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      showProblem(runtime, {
        message: "已阻止组合键创建 HUB LLM Key。",
        recovery: "请使用普通左键点击创建按钮，以便 HUB Companion 接管整个流程。",
        tab: "market",
      });
      return;
    }

    const listing = listingFromCreateButton(button);
    if (!listing) {
      showProblem(runtime, {
        message: "无法读取该卡片的 HUB channel/model 元数据，已阻止创建。",
        recovery: "HUB 市场结构可能已变化；请更新 HUB Companion，避免创建未关联的 Key。",
        tab: "market",
      });
      return;
    }
    const config = hijackConfigProblem(runtime);
    if (config) {
      showProblem(runtime, config);
      return;
    }
    const projectId = runtime.projectId();
    if (!projectId) {
      showProblem(runtime, {
        message: "HUB 当前没有选中项目，无法创建 HUB LLM Key。",
        recovery: "请在 HUB 顶部的项目选择器中选择项目，然后重新点击卡片按钮。",
        tab: "market",
      });
      return;
    }

    if (!listing.models || listing.models.length !== 1) {
      runtime.hijack.openSetup(listing, projectId);
      return;
    }

    try {
      runtime.companion.selectListing(listing, projectId, listing.models);
      runtime.hijack.openFlow();
    } catch (error) {
      const mapped = toCompanionError(error, "flow");
      runtime.hijack.showProblem(mapped.message, mapped.recovery, "flow");
    }
  };

  document.addEventListener("click", onClick, true);
  return () => document.removeEventListener("click", onClick, true);
}
