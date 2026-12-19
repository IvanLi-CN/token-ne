import { type FormEvent, useMemo, useState } from "react";
import { toCompanionError } from "../../core/errors";
import { KEY_NAME_PREFIX, HUB_ORIGIN } from "../metadata";
import { keyActionState, type ManagedKeyRow } from "../../core/managed-keys";
import type { HubKey } from "../../core/schemas";
import type { CompanionRuntime } from "../app";
import { ErrorNotice, formatDate, Loading, statusLabel, useManagedKeys } from "./common";

function describe(error: unknown, source: "hub" | "tokenne" | "flow") {
  const mapped = toCompanionError(error, source);
  return { message: mapped.message, recovery: mapped.recovery };
}

export function KeysView({
  runtime,
  onFlowStarted,
}: {
  runtime: CompanionRuntime;
  onFlowStarted: () => void;
}) {
  const { data, loading, error, reload } = useManagedKeys(runtime);
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  const rows = data?.rows ?? [];
  const hasErrors = Boolean(data?.hubError || data?.tokenneError || error);

  return (
    <div className="tnx-section">
      <div className="tnx-actions">
        <button className="tnx-button" type="button" disabled={loading} onClick={reload}>
          刷新 Key 列表
        </button>
        <a className="tnx-link" href={HUB_ORIGIN} target="_blank" rel="noreferrer noopener">
          在 HUB 中管理 Key
        </a>
        <a
          className="tnx-link"
          href={runtime.openInTokenNe("/system/api-keys")}
          target="_blank"
          rel="noreferrer noopener"
        >
          管理 System API Key
        </a>
      </div>

      {error ? <ErrorNotice message={error} recovery="检查 HUB 登录与 token-ne 配置后重试。" /> : null}
      {data?.hubError ? (
        <ErrorNotice message={`HUB Key 列表读取失败：${data.hubError}`} recovery="在 hub.linux.do 重新登录后刷新。" />
      ) : null}
      {data?.tokenneError ? (
        <ErrorNotice
          message={`token-ne 上游列表读取失败：${data.tokenneError}`}
          recovery="检查 System API Key、scope 与网络；确认脚本是从该 token-ne 实例安装的。"
        />
      ) : null}
      {actionMessage ? (
        <div className="tnx-notice tnx-success" role="status">
          {actionMessage}
        </div>
      ) : null}
      {loading && !data ? <Loading label="正在读取 HUB Key 与 token-ne 上游…" /> : null}
      {!loading && !hasErrors && rows.length === 0 ? (
        <div className="tnx-empty">
          没有以 {KEY_NAME_PREFIX} 开头的 Key，也没有被 Managed upstream 引用的导入 Key。
        </div>
      ) : null}

      <div className="tnx-section">
        {rows.map((row, index) => (
          <KeyRow
            key={row.hubKey?.id ?? row.upstream?.id ?? `row-${index}`}
            runtime={runtime}
            row={row}
            associationKnown={!data?.tokenneError}
            hubKnown={!data?.hubError}
            onChanged={(message) => {
              setActionMessage(message);
              reload();
            }}
          />
        ))}
      </div>

      <ImportForm runtime={runtime} keys={data?.keys ?? []} onFlowStarted={onFlowStarted} />
    </div>
  );
}

function KeyRow({
  runtime,
  row,
  associationKnown,
  hubKnown,
  onChanged,
}: {
  runtime: CompanionRuntime;
  row: ManagedKeyRow;
  associationKnown: boolean;
  hubKnown: boolean;
  onChanged: (message: string) => void;
}) {
  const key = row.hubKey;
  const upstream = row.upstream;
  const actions = keyActionState(row);
  const [confirm, setConfirm] = useState<"disable" | "archive" | "archiveUpstream" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; recovery: string } | null>(null);

  const act = async (action: "disable" | "archive" | "archiveUpstream") => {
    if (!key) return;
    setBusy(true);
    setError(null);
    try {
      if (action === "archiveUpstream") {
        // The reverse of the cascade: the key is already finished, but this side
        // still routes through it. Archiving the upstream is the only action that
        // makes the two sides agree again.
        if (!upstream) return;
        await runtime.archiveUpstream(upstream.id);
        onChanged(`已归档关联上游 ${upstream.name}（可在 token-ne 回收站恢复）。`);
      } else if (action === "disable") {
        const status = await runtime.disableHubKey(key.id);
        onChanged(`已请求禁用 ${key.name}，HUB 返回状态：${statusLabel(status)}。`);
      } else {
        await runtime.archiveHubKey(key.id);
        // An archived Key can never authenticate again, so leaving its upstream
        // enabled guarantees 100% failures. Archive is reversible in token-ne.
        if (upstream) {
          try {
            await runtime.archiveUpstream(upstream.id);
            onChanged(
              `已归档 HUB LLM Key ${key.name}，并归档关联上游 ${upstream.name}（可在 token-ne 回收站恢复）。`,
            );
          } catch (upstreamFailure) {
            const mapped = describe(upstreamFailure, "tokenne");
            setError({
              message: `HUB LLM Key ${key.name} 已归档，但关联上游归档失败：${mapped.message}`,
              recovery: `${mapped.recovery} 请手动归档上游 ${upstream.name}，否则它会持续报错。`,
            });
          }
        } else {
          onChanged(`已归档 HUB LLM Key ${key.name}。`);
        }
      }
      setConfirm(null);
    } catch (failure) {
      setError(describe(failure, "hub"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="tnx-card">
      <div className="tnx-row">
        <div>
          <div className="tnx-title-sm">
            {key?.name ?? (hubKnown ? "（Key 不在当前 HUB 列表）" : "（HUB Key 列表读取失败，名称未知）")}
          </div>
          <div className="tnx-meta tnx-mono">{key?.id ?? upstream?.source?.hub_key_id ?? "未知 Key ID"}</div>
        </div>
        <div className="tnx-actions">
          {row.prefixManaged ? <span className="tnx-badge">{KEY_NAME_PREFIX} 前缀</span> : null}
          {upstream?.source?.imported ? <span className="tnx-badge">导入 Key</span> : null}
          <span className="tnx-badge">状态：{statusLabel(key?.status ?? null)}</span>
        </div>
      </div>
      <div className="tnx-meta">
        profile：{key?.profile.activeProfile ?? "未知"}
        {key?.profile.profiles.length
          ? `（${key.profile.profiles.length} 个 profile，激活 profile 含 ${
              key.profile.profiles.find((profile) => profile.name === key.profile.activeProfile)?.modelIds
                ?.length ?? 0
            } 个模型）`
          : ""}
      </div>
      <div className="tnx-meta">创建时间：{formatDate(key?.createdAt ?? null)}</div>
      <div className="tnx-meta">
        关联上游：{" "}
        {upstream ? (
          <a
            className="tnx-link"
            href={runtime.openInTokenNe(`/upstreams/${upstream.id}/settings`)}
            target="_blank"
            rel="noreferrer noopener"
          >
            {upstream.name}（{upstream.id}）
          </a>
        ) : associationKnown ? (
          "未关联"
        ) : (
          "未知（上游列表读取失败）"
        )}
      </div>

      {error ? <ErrorNotice message={error.message} recovery={error.recovery} /> : null}
      {confirm ? (
        <div className="tnx-notice tnx-warning" role="alert">
          <div>
            {confirm === "disable"
              ? `确认禁用 ${key?.name ?? ""}？关联上游会失去凭据并持续报错，但不会被归档。`
              : confirm === "archiveUpstream"
                ? `确认归档关联上游 ${upstream?.name ?? ""}？它仍指向已不可用的 Key，会持续 100% 失败；可在 token-ne 回收站恢复。`
                : upstream
                  ? `确认归档 ${key?.name ?? ""}？HUB 侧不可恢复；关联上游 ${upstream.name} 会同时归档（token-ne 可恢复）。`
                  : `确认归档 ${key?.name ?? ""}？HUB 侧不可恢复；该 Key 没有关联的 token-ne 上游。`}
          </div>
          <div className="tnx-actions">
            <button
              className="tnx-button tnx-button--danger"
              type="button"
              disabled={busy}
              onClick={() => void act(confirm)}
            >
              {busy ? "提交中…" : "确认"}
            </button>
            <button
              className="tnx-button tnx-button--ghost"
              type="button"
              disabled={busy}
              onClick={() => setConfirm(null)}
            >
              取消
            </button>
          </div>
        </div>
      ) : (
        <div className="tnx-actions">
          {actions.canDisable || actions.canArchive ? (
            <button
              className="tnx-button"
              type="button"
              disabled={!actions.canDisable || busy}
              onClick={() => setConfirm("disable")}
            >
              禁用
            </button>
          ) : null}
          {actions.archiveBlocked === "imported" ? (
            <span className="tnx-meta">导入 Key 只能从本地流程丢弃，不能归档。</span>
          ) : actions.archiveBlocked === "archived" ? (
            <span className="tnx-meta">该 Key 已归档，HUB 侧不能再操作。</span>
          ) : actions.archiveBlocked === "missing" ? (
            <span className="tnx-meta">该 Key 不在当前 HUB 列表。</span>
          ) : (
            <button
              className="tnx-button tnx-button--danger"
              type="button"
              disabled={busy}
              onClick={() => setConfirm("archive")}
            >
              归档
            </button>
          )}
          {actions.canArchiveUpstream && upstream ? (
            <button
              className="tnx-button tnx-button--danger"
              type="button"
              disabled={busy}
              onClick={() => setConfirm("archiveUpstream")}
            >
              归档关联上游
            </button>
          ) : null}
        </div>
      )}
    </article>
  );
}

function ImportForm({
  runtime,
  keys,
  onFlowStarted,
}: {
  runtime: CompanionRuntime;
  keys: HubKey[];
  onFlowStarted: () => void;
}) {
  const [keyId, setKeyId] = useState("");
  const [plaintext, setPlaintext] = useState("");
  const [projectId, setProjectId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; recovery: string } | null>(null);

  const selected = useMemo(() => keys.find((key) => key.id === keyId) ?? null, [keys, keyId]);
  const resolvedProjectId = selected?.projectId ?? projectId;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const before = runtime.companion.getState();
    setError(null);
    setBusy(true);
    try {
      await runtime.companion.importKey({
        keyId,
        keyName: selected?.name ?? "",
        projectId: resolvedProjectId,
        plaintext,
        listing: null,
      });
      onFlowStarted();
    } catch (failure) {
      setError(describe(failure, "flow"));
      if (runtime.companion.getState() !== before) onFlowStarted();
    } finally {
      setPlaintext("");
      setBusy(false);
    }
  };

  return (
    <form className="tnx-card tnx-card--muted tnx-section" onSubmit={submit}>
      <div className="tnx-title-sm">导入已有 HUB LLM Key</div>
      <div className="tnx-meta">
        不会创建、改名或归档 Key，也不会修改 profile；校验 /v1/models 后创建 Managed upstream。
      </div>
      <div className="tnx-field">
        <label className="tnx-label" htmlFor="tnx-import-key">
          目标 HUB LLM Key
        </label>
        <select
          id="tnx-import-key"
          className="tnx-select"
          value={keyId}
          onChange={(event) => setKeyId(event.target.value)}
        >
          <option value="">选择 HUB Key</option>
          {keys
            .filter((key) => key.status?.toLowerCase() !== "archived")
            .map((key) => (
              <option key={key.id} value={key.id}>
                {key.name}（{key.id}）
              </option>
            ))}
        </select>
      </div>
      <div className="tnx-field">
        <label className="tnx-label" htmlFor="tnx-import-project">
          HUB 项目 ID
        </label>
        <input
          id="tnx-import-project"
          className="tnx-input"
          value={resolvedProjectId}
          disabled={Boolean(selected?.projectId)}
          placeholder="HUB 未返回 projectID 时手动填写"
          onChange={(event) => setProjectId(event.target.value)}
        />
      </div>
      <div className="tnx-field">
        <label className="tnx-label" htmlFor="tnx-import-secret">
          HUB LLM Key 明文
        </label>
        <input
          id="tnx-import-secret"
          className="tnx-input tnx-mono"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={plaintext}
          placeholder="只在当前操作内存中使用，不写入存储"
          onChange={(event) => setPlaintext(event.target.value)}
        />
      </div>
      {error ? <ErrorNotice message={error.message} recovery={error.recovery} /> : null}
      <div className="tnx-actions">
        <button
          className="tnx-button tnx-button--primary"
          type="submit"
          disabled={busy || !keyId || !plaintext.trim() || !resolvedProjectId.trim()}
        >
          {busy ? "校验中…" : "校验 Key 并开始导入"}
        </button>
      </div>
    </form>
  );
}
