import { useState } from "react";
import { toCompanionError } from "../../core/errors";
import { HUB_ORIGIN, HUB_SUPPORTED_VERSION } from "../metadata";
import { SCRIPT_VERSION } from "../meta";
import type { CompanionRuntime } from "../app";
import {
  ErrorNotice,
  useDiagnostics,
  useHubStatus,
  useSettingsSnapshot,
} from "./common";

function formatTimestamp(at: number): string {
  return new Date(at).toLocaleTimeString("zh-CN");
}

/** Invalidates an in-flight Key validation when the user clears or saves another value. */
let keyWriteEpoch = 0;

export function SettingsView({ runtime }: { runtime: CompanionRuntime }) {
  const settingsVersion = useSettingsSnapshot(runtime);
  const status = useHubStatus(runtime);
  const entries = useDiagnostics(runtime);
  const [originInput, setOriginInput] = useState(runtime.settings.getOrigin());
  const [originMessage, setOriginMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [keyInput, setKeyInput] = useState("");
  const [keyMessage, setKeyMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyNeedsConfirm, setKeyNeedsConfirm] = useState(false);
  const [session, setSession] = useState(runtime.session());
  const [diagnosticsMessage, setDiagnosticsMessage] = useState<string | null>(null);
  const [statusBusy, setStatusBusy] = useState(false);

  const runtimeOrigin = runtime.settings.getOrigin();
  const systemKeyConfigured = Boolean(runtime.settings.getSystemApiKey());
  const diagnosticsEnabled = runtime.settings.diagnosticsEnabled();

  const hostMismatch = (() => {
    try {
      return new URL(runtimeOrigin).origin !== new URL(runtime.buildOrigin).origin;
    } catch {
      return true;
    }
  })();

  const saveOrigin = () => {
    try {
      const saved = runtime.settings.setOrigin(originInput);
      setOriginInput(saved);
      setOriginMessage({ ok: true, text: `已保存运行时 origin：${saved}` });
    } catch (failure) {
      setOriginMessage({ ok: false, text: failure instanceof Error ? failure.message : String(failure) });
    }
  };

  const persistKey = (value: string, verified: boolean) => {
    keyWriteEpoch += 1;
    runtime.settings.setSystemApiKey(value);
    setKeyInput("");
    setKeyNeedsConfirm(false);
    setKeyMessage({
      ok: true,
      text: verified
        ? "System API Key 已验证并保存到 GM 存储；HUB session token 不在此存储中。"
        : "System API Key 未通过验证，但已按要求保存到 GM 存储；请确认网络与 scopes。",
    });
  };

  const saveKey = async () => {
    const candidate = keyInput.trim();
    if (!candidate) return;
    const epoch = keyWriteEpoch;
    setKeyBusy(true);
    setKeyNeedsConfirm(false);
    setKeyMessage(null);
    try {
      await runtime.validateSystemKey(candidate);
      if (epoch !== keyWriteEpoch) return;
      persistKey(candidate, true);
    } catch (failure) {
      const mapped = toCompanionError(failure, "tokenne");
      setKeyMessage({
        ok: false,
        text: `System API Key 验证失败：${mapped.message}。可点击“仍然保存”继续保存。`,
      });
      setKeyNeedsConfirm(true);
    } finally {
      setKeyBusy(false);
    }
  };

  const saveUnverifiedKey = () => {
    const candidate = keyInput.trim();
    if (candidate) persistKey(candidate, false);
  };

  const clearKey = () => {
    keyWriteEpoch += 1;
    runtime.settings.setSystemApiKey(null);
    setKeyInput("");
    setKeyNeedsConfirm(false);
    setKeyMessage({
      ok: true,
      text: "已清除本地 System API Key；请同时在 token-ne 中撤销该 Key。",
    });
  };

  const refreshStatus = async () => {
    setStatusBusy(true);
    try {
      await runtime.status.refresh();
      setSession(runtime.session());
    } finally {
      setStatusBusy(false);
    }
  };

  const copyDiagnostics = async () => {
    const text = [
      `token-ne HUB Companion v${SCRIPT_VERSION}`,
      `build origin: ${runtime.buildOrigin}`,
      `runtime origin: ${runtimeOrigin}`,
      `HUB version: ${status.version ?? "未知"}`,
      ...entries.map((entry) => `${formatTimestamp(entry.at)} [${entry.level}] ${entry.message}`),
    ].join("\n");
    try {
      await navigator.clipboard.writeText(text);
      setDiagnosticsMessage("诊断已复制到剪贴板（不含凭据）。");
    } catch {
      setDiagnosticsMessage("无法写入剪贴板；请在支持的浏览器中手动复制。");
    }
  };

  return (
    <div className="tnx-section" data-settings-version={settingsVersion}>
      <div className="tnx-card tnx-section">
        <div className="tnx-title-sm">token-ne 连接</div>
        <div className="tnx-field">
          <span className="tnx-label">构建时 origin（@connect 固定）</span>
          <div className="tnx-mono">{runtime.buildOrigin}</div>
        </div>
        <div className="tnx-field">
          <label className="tnx-label" htmlFor="tnx-origin">
            运行时 origin（只改变请求目标）
          </label>
          <div className="tnx-actions">
            <input
              id="tnx-origin"
              className="tnx-input tnx-mono"
              value={originInput}
              onChange={(event) => setOriginInput(event.target.value)}
            />
            <button className="tnx-button" type="button" onClick={saveOrigin}>
              保存
            </button>
          </div>
        </div>
        {originMessage ? (
          <div className={`tnx-notice ${originMessage.ok ? "tnx-success" : "tnx-error"}`} role="status">
            {originMessage.text}
          </div>
        ) : null}
        {hostMismatch ? (
          <div className="tnx-notice tnx-warning" role="status">
            运行时 origin 与构建时 origin 不同；脚本管理器可能阻止 GM_xmlhttpRequest。要切换
            origin，请用目标 origin 重新构建并安装脚本。
          </div>
        ) : null}
      </div>

      <div className="tnx-card tnx-section">
        <div className="tnx-title-sm">System API Key</div>
        <div className={`tnx-notice ${systemKeyConfigured ? "tnx-success" : "tnx-warning"}`} role="status">
          {systemKeyConfigured ? "已配置（只保存在 GM 存储，界面不回显明文）" : "未配置"}
        </div>
        <div className="tnx-field">
          <label className="tnx-label" htmlFor="tnx-system-key">
            粘贴 token-ne 系统模块创建的 Key
          </label>
          <input
            id="tnx-system-key"
            className="tnx-input tnx-mono"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={keyInput}
            disabled={keyBusy}
            placeholder="Bearer 凭据，仅用于调用 token-ne 管理 API"
            onChange={(event) => setKeyInput(event.target.value)}
          />
        </div>
        {keyMessage ? (
          <div
            className={`tnx-notice ${keyMessage.ok ? "tnx-success" : "tnx-error"}`}
            role={keyMessage.ok ? "status" : "alert"}
          >
            {keyMessage.text}
          </div>
        ) : null}
        <div className="tnx-actions">
          <button
            className="tnx-button"
            type="button"
            disabled={!keyInput.trim() || keyBusy}
            onClick={() => void saveKey()}
          >
            {keyBusy ? "验证中…" : "验证并保存 Key"}
          </button>
          {keyNeedsConfirm && keyInput.trim() ? (
            <button
              className="tnx-button tnx-button--danger"
              type="button"
              disabled={keyBusy}
              onClick={saveUnverifiedKey}
            >
              仍然保存
            </button>
          ) : null}
          <button
            className="tnx-button tnx-button--danger"
            type="button"
            disabled={!systemKeyConfigured || keyBusy}
            onClick={clearKey}
          >
            清除本地 Key
          </button>
          <a
            className="tnx-link"
            href={runtime.openInTokenNe("/system/api-keys")}
            target="_blank"
            rel="noreferrer noopener"
          >
            在 token-ne 中管理系统 API Key
          </a>
        </div>
        <div className="tnx-meta">
          需要 upstreams:write、upstreams:read、models:fetch 三个 scope。
        </div>
      </div>

      <div className="tnx-card tnx-section">
        <div className="tnx-title-sm">HUB 会话与版本</div>
        <div className="tnx-meta">
          登录状态：{sessionLabel(session)}
          {session.expiresAt ? ` · 到期 ${new Date(session.expiresAt).toLocaleString("zh-CN")}` : ""}
        </div>
        <div className="tnx-meta">
          HUB 版本：{status.version ?? "未知"} · 兼容性：{status.compatibility.label} · 支持{" "}
          {HUB_SUPPORTED_VERSION}
        </div>
        {status.error ? <ErrorNotice message={status.error} recovery="HUB /health 不可用；写入保持阻止。" /> : null}
        {status.compatibility.reason ? (
          <div className="tnx-notice tnx-warning" role="status">
            {status.compatibility.reason}
          </div>
        ) : null}
        <div className="tnx-actions">
          <button
            className="tnx-button"
            type="button"
            disabled={statusBusy}
            onClick={() => void refreshStatus()}
          >
            {statusBusy ? "检测中…" : "刷新 HUB 状态"}
          </button>
          <a className="tnx-link" href={HUB_ORIGIN} target="_blank" rel="noreferrer noopener">
            打开 HUB
          </a>
          <span className="tnx-meta">脚本版本 {SCRIPT_VERSION}</span>
        </div>
        <div className="tnx-meta">
          HUB session token 只从页面存储读入内存，用于 HUB 请求；不写入 GM 存储、不进入 token-ne。
        </div>
      </div>

      <div className="tnx-card tnx-section">
        <div className="tnx-title-sm">诊断</div>
        <label className="tnx-check">
          <input
            type="checkbox"
            checked={diagnosticsEnabled}
            onChange={(event) => runtime.settings.setDiagnosticsEnabled(event.target.checked)}
          />
          显示本地诊断日志
        </label>
        <div className="tnx-meta">
          诊断只保存在当前页面内存，不上报；关闭时不显示、不复制。日志不包含 HUB session token、System API
          Key 或 HUB LLM Key。
        </div>
        {diagnosticsMessage ? (
          <div className="tnx-notice" role="status">
            {diagnosticsMessage}
          </div>
        ) : null}
        <div className="tnx-actions">
          <button
            className="tnx-button"
            type="button"
            disabled={!diagnosticsEnabled || entries.length === 0}
            onClick={() => void copyDiagnostics()}
          >
            复制诊断
          </button>
          <button
            className="tnx-button tnx-button--ghost"
            type="button"
            disabled={entries.length === 0}
            onClick={() => runtime.diagnostics.clear()}
          >
            清空
          </button>
        </div>
        {diagnosticsEnabled && entries.length > 0 ? (
          <div className="tnx-scroll">
            {[...entries]
              .reverse()
              .slice(0, 50)
              .map((entry, index) => (
                <div className="tnx-meta tnx-mono" key={`${entry.at}-${index}`}>
                  {formatTimestamp(entry.at)} [{entry.level}] {entry.message}
                </div>
              ))}
          </div>
        ) : null}
        {diagnosticsEnabled && entries.length === 0 ? (
          <div className="tnx-empty">暂无诊断记录。</div>
        ) : null}
      </div>
    </div>
  );
}

function sessionLabel(session: { status: string; expiresAt: number | null }): string {
  switch (session.status) {
    case "valid":
      return "已登录（token 有效）";
    case "expired":
      return "已过期，请重新登录 HUB";
    case "unknown":
      return "已找到 token（无法解析到期时间）";
    default:
      return "未找到 token，请登录 hub.linux.do";
  }
}
