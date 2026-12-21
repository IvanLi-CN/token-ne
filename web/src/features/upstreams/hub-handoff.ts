import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";
import type { Capability, UpstreamInput, UpstreamTier, WireProtocol } from "./api";

const HUB_COMPANION_ORIGIN = "https://hub.linux.do";
const HUB_HANDOFF_PARAM = "hub_handoff";

export interface HubHandoffPrefill {
  name: string;
  base_url: string;
  api_key: string;
  capabilities: Capability[];
  candidates: string[];
}

interface HubHandoffSubmit {
  name: string;
  base_url: string;
  enabled: boolean;
  tier?: UpstreamTier;
  models: Capability[];
  wire_protocol: WireProtocol | null;
  request_compression_algorithm?: UpstreamInput["request_compression_algorithm"];
  egress_proxy_ids: string[];
  egress_selection?: UpstreamInput["egress_selection"];
  connect_timeout_ms?: number;
  first_byte_timeout_ms?: number;
  idle_timeout_ms?: number;
  image_max_attempts?: number;
}

interface HandoffPending {
  resolve: () => void;
  reject: (failure: Error) => void;
  timer: number;
}

function asHandoffRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const UPSTREAM_TIER: Record<UpstreamTier, true> = {
  primary: true,
  standard: true,
  last_resort: true,
  blocked: true,
  disabled: true,
};

function isUpstreamTier(value: string): value is UpstreamTier {
  return Object.hasOwn(UPSTREAM_TIER, value);
}

function asHandoffCapability(value: unknown): value is Capability {
  const record = asHandoffRecord(value);
  if (!record) return false;
  const tier = record.tier;
  return (
    typeof record.upstream_model_id === "string" &&
    typeof record.model_id === "string" &&
    (tier === null || (typeof tier === "string" && isUpstreamTier(tier)))
  );
}

/**
 * HUB Companion 创建上游的回传握手：父窗口按 handoff id 下发预填信息，子窗口
 * 把提交体回传并等待创建结果。所有状态都只在本次打开期间有效。
 */
export function useHubHandoff(createMatch: boolean) {
  const location = useLocation();
  const handoffId = new URLSearchParams(location.search).get(HUB_HANDOFF_PARAM);
  const [prefill, setPrefill] = useState<HubHandoffPrefill | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A finished handoff keeps the window open: closing it from script raced the
  // save and the browser asked "离开此网站？" over an upstream that did exist.
  const [done, setDone] = useState<{ name: string } | null>(null);
  const settled = useRef(false);
  const run = useRef(0);
  const pending = useRef<HandoffPending | null>(null);
  useEffect(() => {
    if (!handoffId || !createMatch) return;
    // Browsing back to a completed handoff must not re-arm the ready ping: the
    // parent already consumed the ack and stopped listening. Deliberately keyed on
    // `done`, not `settled`: `settled` is also set by the cleanup cancel, and a
    // handoff abandoned that way must re-arm so the 15s timeout can explain it.
    if (done) return;
    const currentRun = ++run.current;
    const opener = window.opener;
    if (!opener) {
      setError("未找到 HUB Companion 父窗口；请从 HUB Companion 重新打开本页。");
      return;
    }
    let stopped = false;
    const send = (message: unknown) => {
      if (!stopped) opener.postMessage(message, HUB_COMPANION_ORIGIN);
    };
    const ready = window.setInterval(
      () => send({ type: "token-ne:hub-ready", handoff: handoffId }),
      500,
    );
    const readyTimeout = window.setTimeout(() => {
      window.clearInterval(ready);
      setError("等待 HUB Companion 预填超时；请回到 HUB Companion 重新打开本页。");
    }, 15_000);
    const finish = (failure?: Error) => {
      const waiting = pending.current;
      if (!waiting) return;
      window.clearTimeout(waiting.timer);
      pending.current = null;
      if (failure) waiting.reject(failure);
      else waiting.resolve();
    };
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== HUB_COMPANION_ORIGIN || event.source !== opener) return;
      const data = asHandoffRecord(event.data);
      if (!data || data.handoff !== handoffId) return;
      if (data.type === "hub-companion:prefill") {
        const payload = asHandoffRecord(data.payload);
        if (
          !payload ||
          typeof payload.name !== "string" ||
          typeof payload.base_url !== "string" ||
          typeof payload.api_key !== "string" ||
          !Array.isArray(payload.capabilities) ||
          !payload.capabilities.every(asHandoffCapability) ||
          !Array.isArray(payload.candidates) ||
          !payload.candidates.every((candidate) => typeof candidate === "string")
        ) {
          setError("HUB Companion 返回的预填信息不完整。");
          return;
        }
        window.clearInterval(ready);
        window.clearTimeout(readyTimeout);
        setError(null);
        setPrefill({
          name: payload.name,
          base_url: payload.base_url,
          api_key: payload.api_key,
          capabilities: payload.capabilities as Capability[],
          candidates: payload.candidates as string[],
        });
        return;
      }
      if (data.type === "hub-companion:created") {
        const payload = asHandoffRecord(data.payload);
        settled.current = true;
        finish();
        setDone({
          name: typeof payload?.name === "string" && payload.name.trim() ? payload.name.trim() : "",
        });
        // The handoff editor suppresses `beforeunload` after this confirmed save,
        // so the popup closes without a "离开此网站？" prompt. The completion
        // panel stays as a fallback for a browser that refuses the close.
        window.close();
        return;
      }
      if (data.type === "hub-companion:error") {
        const payload = asHandoffRecord(data.payload);
        finish(
          new Error(
            typeof payload?.message === "string" ? payload.message : "HUB Companion 创建上游失败。",
          ),
        );
        return;
      }
      if (data.type === "hub-companion:canceled") {
        settled.current = true;
        setError("HUB Companion 已取消该创建流程。");
        finish(new Error("HUB Companion 已取消该创建流程。"));
        // The parent has already abandoned the flow and stopped listening, so the
        // window must not stay open: `close()` is a no-op once settled.
        window.close();
        return;
      }
    };
    send({ type: "token-ne:hub-ready", handoff: handoffId });
    window.addEventListener("message", onMessage);
    return () => {
      stopped = true;
      window.clearInterval(ready);
      window.clearTimeout(readyTimeout);
      window.removeEventListener("message", onMessage);
      window.setTimeout(() => {
        if (run.current !== currentRun || settled.current) return;
        settled.current = true;
        opener.postMessage(
          { type: "token-ne:hub-cancel", handoff: handoffId },
          HUB_COMPANION_ORIGIN,
        );
      }, 0);
      finish(new Error("已关闭 HUB Companion 创建页。"));
    };
  }, [handoffId, createMatch, done]);

  const submit = (body: UpstreamInput & { api_key: string }) => {
    const opener = window.opener;
    if (!opener || !handoffId) {
      return Promise.reject(new Error("HUB Companion 父窗口不可用。"));
    }
    // The Companion rejects an empty binding list; surface it here so older
    // scripts cannot misreport the page's empty model list as malformed.
    if (body.models.length === 0) {
      return Promise.reject(new Error("至少选择一个模型绑定。"));
    }
    const payload: HubHandoffSubmit = {
      name: body.name,
      base_url: body.base_url,
      // Older companions ignore `tier`; deriving `enabled` from it keeps the pair
      // from describing different upstreams.
      enabled: body.tier ? body.tier !== "disabled" : body.enabled,
      ...(body.tier === undefined ? {} : { tier: body.tier }),
      models: body.models,
      wire_protocol: body.wire_protocol ?? null,
      request_compression_algorithm: body.request_compression_algorithm,
      egress_proxy_ids: body.egress_proxy_ids ?? [],
      egress_selection: body.egress_selection,
      connect_timeout_ms: body.connect_timeout_ms,
      first_byte_timeout_ms: body.first_byte_timeout_ms,
      idle_timeout_ms: body.idle_timeout_ms,
      image_max_attempts: body.image_max_attempts ?? 1,
    };
    const { promise, resolve, reject } = (() => {
      let resolve!: () => void;
      let reject!: (failure: Error) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    })();
    const timer = window.setTimeout(() => {
      pending.current = null;
      reject(new Error("HUB Companion 未在 60 秒内返回创建结果。"));
    }, 60_000);
    pending.current = { resolve, reject, timer };
    opener.postMessage(
      { type: "token-ne:hub-submit", handoff: handoffId, payload },
      HUB_COMPANION_ORIGIN,
    );
    return promise;
  };

  const close = () => {
    // A settled handoff must not be canceled when the editor closes after a save.
    if (!settled.current) {
      window.opener?.postMessage(
        { type: "token-ne:hub-cancel", handoff: handoffId },
        HUB_COMPANION_ORIGIN,
      );
      window.close();
      return;
    }
    // After a successful save the page stays open and shows the result; the user
    // closes the window themselves. Script-closing here raced the save and made
    // the browser ask "离开此网站？" about an upstream that did exist.
  };

  const settle = () => {
    settled.current = true;
  };

  /** User-initiated close of the finished handoff window. */
  const dismiss = () => {
    window.close();
  };

  return { handoffId, prefill, error, done, submit, close, dismiss, settle };
}
