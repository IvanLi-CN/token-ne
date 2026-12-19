import { useEffect, useRef, useState } from "react";
import { defaultRecovery, type ErrorKind } from "../../core/errors";
import { PINNED_PROFILE_NAME } from "../../core/companion";
import { currentKey, type FlowStage, type FlowState, type ModelBinding } from "../../core/flow";
import { upstreamName } from "../../core/names";
import { HUB_ORIGIN } from "../metadata";
import type { CompanionRuntime } from "../app";
import { ErrorNotice, useAsyncAction, useFlow, useHandoff } from "./common";

const STAGE_LABEL: Record<FlowStage, string> = {
  selected: "已选择 HUB listing",
  key_created: "创建并固定 HUB LLM Key",
  key_imported: "已选定导入 Key",
  profile_pinned: "profile 已固定",
  models_selected: "模型绑定已确认",
  upstream_created: "token-ne 上游已创建",
  failed: "流程失败",
  archived: "Key 已归档",
  needs_cleanup: "需要人工清理",
};

function nextStepFor(state: FlowState): string {
  switch (state.stage) {
    case "selected":
      return "创建 HUB LLM Key 并固定 profile";
    case "key_created":
      return "等待 profile 固定完成";
    case "profile_pinned":
    case "key_imported":
      return state.candidates === null ? "等待模型发现完成" : "在 token-ne 新窗口配置并创建上游";
    case "models_selected":
      return "创建 token-ne 上游";
    case "upstream_created":
      return "结束流程，并在 token-ne 中检查上游";
    case "failed": {
      if (!state.retained.key) return "重试创建，或结束流程";
      if (state.canRetry) return "按错误提示重试，或放弃";
      return state.retained.key.imported ? "放弃导入" : "归档并放弃";
    }
    case "archived":
    case "needs_cleanup":
      return "在 HUB 中核对 Key 后关闭";
  }
}

function progressFor(state: FlowState): { steps: string[]; done: number; current: number } {
  const imported =
    state.stage === "upstream_created" ? state.imported : currentKey(state)?.imported === true;
  const steps = imported
    ? ["导入 Key", "选择模型", "创建 token-ne 上游"]
    : ["创建 Key", "固定 profile", "选择模型", "创建 token-ne 上游"];
  switch (state.stage) {
    case "selected":
      return { steps, done: 0, current: 0 };
    case "key_created":
      return { steps, done: 1, current: 1 };
    case "key_imported":
      return { steps, done: 1, current: 1 };
    case "profile_pinned":
      return { steps, done: 2, current: 2 };
    case "models_selected":
      return { steps, done: imported ? 2 : 3, current: imported ? 2 : 3 };
    case "upstream_created":
      return { steps, done: steps.length, current: steps.length };
    case "failed": {
      if (state.canRetry === "create") return { steps, done: 0, current: 0 };
      const stage = state.failure.stage;
      if (stage === "key_created") return { steps, done: 1, current: 1 };
      if (stage === "key_imported") return { steps, done: 1, current: 1 };
      if (stage === "profile_pinned") return { steps, done: 2, current: 2 };
      if (stage === "models_selected") return { steps, done: imported ? 2 : 3, current: imported ? 2 : 3 };
      return { steps, done: 0, current: 0 };
    }
    default:
      return { steps, done: 0, current: 0 };
  }
}

export function FlowView({ runtime }: { runtime: CompanionRuntime }) {
  const state = useFlow(runtime);
  const action = useAsyncAction();
  const handoff = useHandoff(runtime);
  const autoOpened = useRef<string | null>(null);

  useEffect(() => {
    if (!state) return;
    if (
      (state.stage !== "profile_pinned" && state.stage !== "key_imported") ||
      state.candidates === null
    ) {
      return;
    }
    if (autoOpened.current === state.key.id) return;
    autoOpened.current = state.key.id;
    runtime.handoff.open();
  }, [state, runtime]);

  if (!state) {
    return (
      <div className="tnx-empty">
        没有进行中的流程。请从市场选择 listing，或在 Managed Keys 中导入已有 HUB LLM Key。
      </div>
    );
  }

  const progress = progressFor(state);
  const run = (task: () => Promise<void>) => {
    void action.run(task);
  };

  return (
    <div className="tnx-section">
      <div className="tnx-row">
        <div className="tnx-title-sm">{STAGE_LABEL[state.stage]}</div>
        {action.busy ? <span className="tnx-badge">请求进行中…</span> : null}
      </div>

      <div className="tnx-meta">下一步：{nextStepFor(state)}</div>
      <div className="tnx-progress" aria-label="流程进度">
        {progress.steps.map((step, index) => {
          const status =
            index < progress.done ? "done" : index === progress.current ? "current" : "pending";
          return (
            <span className="tnx-step" data-state={status} key={step}>
              {index + 1}. {step}
              {status === "done" ? "（已完成）" : status === "current" ? "（当前）" : ""}
            </span>
          );
        })}
      </div>

      {action.error ? (
        <ErrorNotice message={action.error.message} recovery={action.error.recovery} />
      ) : null}

      {state.stage === "selected" ? (
        <div className="tnx-card tnx-section">
          <div className="tnx-title-sm">{state.listing.name}</div>
          <div className="tnx-meta tnx-mono">listing {state.listing.id}</div>
          <div className="tnx-meta">项目 ID：{state.projectId}</div>
          <div className="tnx-meta">固定模型：{state.modelIds.join("、")}</div>
          <div className="tnx-notice tnx-warning">
            下一步会在 HUB 创建
            <span className="tnx-mono"> token-ne/ </span>
            前缀的 HUB LLM Key，并立即用
            <span className="tnx-mono"> {PINNED_PROFILE_NAME} </span>
            profile 固定上述模型；固定完成前不会把它交给 token-ne。
          </div>
          <div className="tnx-actions">
            <button
              className="tnx-button tnx-button--primary"
              type="button"
              disabled={action.busy}
              onClick={() => run(async () => runtime.companion.createKeyAndPin())}
            >
              {action.busy ? "正在创建…" : "创建 HUB LLM Key 并固定 profile"}
            </button>
            <button
              className="tnx-button tnx-button--ghost"
              type="button"
              disabled={action.busy}
              onClick={() => runtime.companion.reset()}
            >
              取消
            </button>
          </div>
        </div>
      ) : null}

      {state.stage === "key_created" ? (
        <div className="tnx-card tnx-section">
          <div className="tnx-meta">HUB LLM Key：{state.key.name}</div>
          <div className="tnx-meta tnx-mono">{state.key.id}</div>
          <div className="tnx-meta">正在固定 profile 到 {state.modelIds.join("、")}…</div>
        </div>
      ) : null}

      {state.stage === "profile_pinned" || state.stage === "key_imported" ? (
        <div className="tnx-card tnx-section">
          <div className="tnx-meta">
            HUB LLM Key：{state.key.name}（<span className="tnx-mono">{state.key.id}</span>）
          </div>
          {state.stage === "profile_pinned" ? (
            <div className="tnx-meta">profile：{PINNED_PROFILE_NAME} · 固定模型 {state.modelIds.join("、")}</div>
          ) : (
            <div className="tnx-meta">导入路径：不修改 Key 名称、profile 或状态。</div>
          )}
          {state.candidates === null ? (
            <div className="tnx-empty" role="status">
              正在通过 token-ne 读取该 Key 的 /v1/models…
            </div>
          ) : (
            <>
              <div className="tnx-notice tnx-warning">
                下一步将在新窗口打开 token-ne 创建上游页；在那里选择模型、配置出站与超时。保存后自动完成，
                {state.stage === "key_imported"
                  ? "取消或关闭窗口只会丢弃本次导入，不会改动 HUB 中的 Key。"
                  : "取消或关闭窗口会归档当前 HUB LLM Key。"}
              </div>
              {handoff.status === "waiting" || handoff.status === "submitting" ? (
                <div className="tnx-notice tnx-success" role="status">
                  {handoff.message ?? "已打开 token-ne 创建上游窗口。"}
                </div>
              ) : null}
              {handoff.status === "error" && handoff.message ? (
                <ErrorNotice message={handoff.message} recovery={handoff.recovery ?? undefined} />
              ) : null}
              <div className="tnx-actions">
                <button
                  className="tnx-button tnx-button--primary"
                  type="button"
                  disabled={action.busy || handoff.status === "submitting"}
                  onClick={() => runtime.handoff.open()}
                >
                  {handoff.status === "waiting" ? "聚焦 token-ne 创建页" : "打开 token-ne 创建上游"}
                </button>
              </div>
              {handoff.status === "error" ? (
                <details className="tnx-section">
                  <summary className="tnx-meta">弹窗被阻止？备用：在面板内手动选择模型</summary>
                  <ModelSelection
                    candidates={state.candidates}
                    busy={action.busy}
                    onSubmit={(bindings) =>
                      run(async () => {
                        runtime.companion.selectModels(bindings);
                      })
                    }
                  />
                </details>
              ) : null}
            </>
          )}
          <div className="tnx-actions">
            <button
              className="tnx-button tnx-button--danger"
              type="button"
              disabled={action.busy || handoff.status === "submitting"}
              onClick={() => run(async () => runtime.handoff.cancel())}
            >
              {state.stage === "key_imported" ? "放弃导入" : "归档并放弃"}
            </button>
          </div>
        </div>
      ) : null}

      {state.stage === "models_selected" ? (
        <div className="tnx-card tnx-section">
          <div className="tnx-title-sm">
            {upstreamName(state.listing?.name ?? state.key.name)}
          </div>
          <div className="tnx-meta">
            HUB LLM Key：{state.key.name}（<span className="tnx-mono">{state.key.id}</span>）
          </div>
          <div className="tnx-meta">模型绑定：</div>
          <ul className="tnx-steps-list">
            {state.bindings.map((binding) => (
              <li key={binding.upstreamModelId}>
                <span className="tnx-mono">{binding.upstreamModelId}</span> →{" "}
                <span className="tnx-mono">{binding.modelId}</span>
              </li>
            ))}
          </ul>
          <div className="tnx-meta">
            发布前会按名称预检查已有上游；只有同一 HUB LLM Key 的 Managed upstream 会被接管，同名但归属不明的会改用序号名称，例如「Fast Relay_1」。
          </div>
          {handoff.status === "waiting" || handoff.status === "submitting" ? (
            <div className="tnx-notice tnx-success" role="status">
              {handoff.message ?? "已打开 token-ne 创建上游窗口。"}
            </div>
          ) : null}
          {handoff.status === "error" && handoff.message ? (
            <ErrorNotice message={handoff.message} recovery={handoff.recovery ?? undefined} />
          ) : null}
          <div className="tnx-actions">
            <button
              className="tnx-button tnx-button--primary"
              type="button"
              disabled={action.busy || handoff.status === "submitting"}
              onClick={() => run(async () => runtime.companion.createUpstream())}
            >
              创建 token-ne 上游
            </button>
            <button
              className="tnx-button tnx-button--danger"
              type="button"
              disabled={action.busy || handoff.status === "submitting"}
              onClick={() => run(async () => runtime.handoff.cancel())}
            >
              {state.key.imported ? "放弃导入" : "归档并放弃"}
            </button>
          </div>
          <div className="tnx-meta">
            {state.key.imported
              ? "在 token-ne 页面保存后会自动完成；取消或关闭该页面只会丢弃本次导入，不会改动 HUB 中的 Key。"
              : "在 token-ne 页面保存后会自动完成；取消或关闭该页面会归档当前 HUB LLM Key。"}
          </div>
        </div>
      ) : null}

      {state.stage === "upstream_created" ? (
        <div className="tnx-card tnx-section">
          <div className="tnx-notice tnx-success" role="status">
            上游已创建：{state.upstreamName}
          </div>
          <div className="tnx-meta">
            <a
              className="tnx-link"
              href={runtime.openInTokenNe(`/upstreams/${state.upstreamId}/settings`)}
              target="_blank"
              rel="noreferrer noopener"
            >
              在 token-ne 中打开上游
            </a>
          </div>
          <div className="tnx-meta tnx-mono">upstream {state.upstreamId}</div>
          <div className="tnx-meta">
            HUB LLM Key：{state.keyName} · 模型 {state.bindings.length} 个
          </div>
          {state.imported ? <div className="tnx-meta">来源：导入已有 Key（audit imported=true）</div> : null}
          {state.adopted ? <div className="tnx-meta">已接管同名且同 HUB LLM Key 的上游，没有创建重复上游。</div> : null}
          <div className="tnx-notice">HUB LLM Key 明文已从流程内存清除，只保存在 token-ne 的加密凭据字段。</div>
          <div className="tnx-actions">
            <button
              className="tnx-button tnx-button--primary"
              type="button"
              onClick={() => runtime.companion.reset()}
            >
              结束
            </button>
            <a className="tnx-link" href={HUB_ORIGIN} target="_blank" rel="noreferrer noopener">
              在 HUB 中管理 Key
            </a>
          </div>
        </div>
      ) : null}

      {state.stage === "failed" ? (
        <div className="tnx-card tnx-section">
          <div className="tnx-notice tnx-error" role="alert">
            <div>失败阶段：{STAGE_LABEL[state.failure.stage]}</div>
            <div>
              原因类别：{state.failure.source} / {state.failure.kind}
              {state.failure.status !== null ? `（HTTP ${state.failure.status}）` : ""}
            </div>
            <div>{state.failure.message}</div>
            <div className="tnx-meta">
              {defaultRecovery(state.failure.source, state.failure.kind as ErrorKind)}
            </div>
          </div>
          {state.retained.key ? (
            <div className="tnx-meta">
              HUB LLM Key：{state.retained.key.name}（
              <span className="tnx-mono">{state.retained.key.id}</span>）
              {state.retained.key.plaintext
                ? " · 明文仅保留在当前会话内存，重试或放弃后清除"
                : " · 明文已清除"}
            </div>
          ) : null}
          {state.retained.bindings ? (
            <div className="tnx-meta">已选绑定：{state.retained.bindings.length} 个模型</div>
          ) : null}
          <div className="tnx-actions">
            {state.canRetry === "create" ? (
              <button
                className="tnx-button tnx-button--primary"
                type="button"
                disabled={action.busy}
                onClick={() =>
                  run(async () => {
                    await runtime.companion.retryCreate();
                    await runtime.companion.createKeyAndPin();
                  })
                }
              >
                重试创建 Key
              </button>
            ) : null}
            {state.canRetry === "models" ? (
              <button
                className="tnx-button tnx-button--primary"
                type="button"
                disabled={action.busy}
                onClick={() => run(async () => runtime.companion.retryModels())}
              >
                重试发现模型
              </button>
            ) : null}
            {state.canRetry === "upstream" ? (
              <button
                className="tnx-button tnx-button--primary"
                type="button"
                disabled={action.busy}
                onClick={() => run(async () => runtime.companion.retryUpstream())}
              >
                重试创建上游
              </button>
            ) : null}
            {state.retained.key ? (
              <button
                className="tnx-button tnx-button--danger"
                type="button"
                disabled={action.busy}
                onClick={() => run(async () => runtime.companion.abandon())}
              >
                {state.archiveRequired ? "归档并放弃" : "放弃导入"}
              </button>
            ) : (
              <button
                className="tnx-button tnx-button--ghost"
                type="button"
                disabled={action.busy}
                onClick={() => runtime.companion.reset()}
              >
                结束流程
              </button>
            )}
          </div>
        </div>
      ) : null}

      {state.stage === "archived" ? (
        <div className="tnx-card tnx-section">
          <div className="tnx-notice tnx-success" role="status">
            {state.reason}
          </div>
          <div className="tnx-meta">
            Key：{state.keyName}（<span className="tnx-mono">{state.keyId}</span>）
          </div>
          <div className="tnx-actions">
            <a className="tnx-link" href={HUB_ORIGIN} target="_blank" rel="noreferrer noopener">
              在 HUB 中核对 Key
            </a>
            <button className="tnx-button" type="button" onClick={() => runtime.companion.reset()}>
              关闭
            </button>
          </div>
        </div>
      ) : null}

      {state.stage === "needs_cleanup" ? (
        <div className="tnx-card tnx-section">
          <div className="tnx-notice tnx-error" role="alert">
            {state.reason}
          </div>
          <div className="tnx-meta">
            Key：{state.keyName ?? "名称未知"}（
            <span className="tnx-mono">{state.keyId ?? "ID 未知"}</span>）
          </div>
          <div className="tnx-actions">
            <button
              className="tnx-button"
              type="button"
              disabled={action.busy || !state.keyId}
              onClick={() => run(async () => runtime.companion.retryArchive())}
            >
              重试归档
            </button>
            <a className="tnx-link" href={HUB_ORIGIN} target="_blank" rel="noreferrer noopener">
              在 HUB 中人工处理
            </a>
            <button className="tnx-button tnx-button--ghost" type="button" onClick={() => runtime.companion.reset()}>
              关闭
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ModelSelection({
  candidates,
  onSubmit,
  busy,
}: {
  candidates: string[];
  onSubmit: (bindings: ModelBinding[]) => void;
  busy: boolean;
}) {
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [targets, setTargets] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  const visible = candidates.filter((modelId) =>
    filter.trim() ? modelId.toLowerCase().includes(filter.trim().toLowerCase()) : true,
  );

  const submit = () => {
    if (selected.length === 0) {
      setError("至少选择一个模型绑定。");
      return;
    }
    const bindings = selected.map((upstreamModelId) => ({
      upstreamModelId,
      modelId: (targets[upstreamModelId] ?? upstreamModelId).trim(),
    }));
    if (bindings.some((binding) => binding.modelId.length === 0)) {
      setError("系统模型 ID 不能为空。");
      return;
    }
    const targetsUsed = new Set(bindings.map((binding) => binding.modelId));
    if (targetsUsed.size !== bindings.length) {
      setError("同一个系统模型不能绑定多次，否则会形成 binding conflict。");
      return;
    }
    setError(null);
    onSubmit(bindings);
  };

  return (
    <div className="tnx-section">
      <div className="tnx-field">
        <label className="tnx-label" htmlFor="tnx-model-filter">
          筛选上游模型
        </label>
        <input
          id="tnx-model-filter"
          className="tnx-input"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      </div>
      <div className="tnx-meta">
        {candidates.length} 个上游模型；勾选要绑定的项，并填写对应的系统模型 ID。默认同名，未勾选的模型不会开放给下游。
        系统模型必须已在 token-ne 中存在；System API Key 没有读取系统模型清单的权限，脚本不会自动创建模型。
      </div>
      <div className="tnx-scroll">
        {visible.map((modelId) => {
          const checked = selected.includes(modelId);
          const inputId = `tnx-target-${encodeURIComponent(modelId)}`;
          return (
            <div className="tnx-model-row" key={modelId}>
              <input
                type="checkbox"
                aria-label={`绑定 ${modelId}`}
                checked={checked}
                onChange={(event) =>
                  setSelected((current) =>
                    event.target.checked
                      ? [...current, modelId]
                      : current.filter((entry) => entry !== modelId),
                  )
                }
              />
              <span className="tnx-mono">{modelId}</span>
              <input
                id={inputId}
                className="tnx-input tnx-mono"
                aria-label={`${modelId} 的系统模型 ID`}
                value={targets[modelId] ?? modelId}
                disabled={!checked}
                onChange={(event) =>
                  setTargets((current) => ({ ...current, [modelId]: event.target.value }))
                }
              />
            </div>
          );
        })}
        {visible.length === 0 ? <div className="tnx-empty">没有匹配的模型。</div> : null}
      </div>
      {error ? <ErrorNotice message={error} /> : null}
      <div className="tnx-actions">
        <button className="tnx-button tnx-button--primary" type="button" disabled={busy} onClick={submit}>
          确认 {selected.length} 个模型绑定
        </button>
      </div>
    </div>
  );
}
