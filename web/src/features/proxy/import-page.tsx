import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { FieldFailure } from "../../components/field-errors";
import { Button, EmptyState, PageHeader, StatusBadge } from "../../components/primitives";
import { SegmentedSwitch } from "../../components/segmented";
import { queryKeys } from "../../lib/query-client";
import { type ProxyImportEntry, type ProxyImportView, proxyImportsApi } from "./api";

type Phase = "input" | "preview" | "done";

const statusTone = {
  valid: "success",
  duplicate: "warning",
  invalid: "error",
} as const;

const statusLabels = {
  valid: "有效",
  duplicate: "重复",
  invalid: "拒绝",
} as const;

function proxyEntryOptions(entry: ProxyImportEntry): string {
  const label = (raw?: string) => {
    if (!raw) return "";
    try {
      const parsed = JSON.parse(raw) as { network?: string; mode?: string };
      return parsed.network ?? parsed.mode ?? "";
    } catch {
      return raw;
    }
  };
  return [label(entry.transport), label(entry.tls)].filter(Boolean).join(" ");
}

function entryLabel(entry: ProxyImportEntry): string {
  return entry.name || entry.server || `第 ${entry.line ?? "?"} 行`;
}

function PreviewEntries({ result }: { result: ProxyImportView }) {
  return (
    <section className="table-scroll" aria-label="导入预览">
      <table>
        <caption className="visually-hidden">导入预览</caption>
        <thead>
          <tr>
            <th scope="col">行号</th>
            <th scope="col">名称</th>
            <th scope="col">协议</th>
            <th scope="col">服务器</th>
            <th scope="col">传输 / TLS</th>
            <th scope="col">凭据</th>
            <th scope="col">状态</th>
          </tr>
        </thead>
        <tbody>
          {result.entries.map((entry, index) => (
            <tr key={`${entry.line ?? index}-${entry.name ?? index}-${entry.status}`}>
              <td className="tabular-nums">{entry.line ?? "—"}</td>
              <td>{entryLabel(entry)}</td>
              <td>{entry.protocol ?? "—"}</td>
              <td>{entry.server ? `${entry.server}:${entry.port ?? "?"}` : "—"}</td>
              <td className="text-xs">{proxyEntryOptions(entry) || "—"}</td>
              <td>{entry.has_credentials ? "已提供" : "无"}</td>
              <td>
                <StatusBadge tone={statusTone[entry.status] ?? "neutral"}>
                  {statusLabels[entry.status] ?? entry.status}
                </StatusBadge>
                {entry.message && (
                  <p className="field-error text-xs">
                    {`${entry.code ?? ""} ${entry.message}`.trim()}
                  </p>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/**
 * 粘贴导入是独立页面：Raw URI 多行、Base64 及 Clash YAML 都由服务端
 * 识别。预览只显示安全摘要，提交只创建有效且不重复的节点。
 */
export function ProxyImportPage() {
  const navigate = useNavigate();
  const client = useQueryClient();
  const [content, setContent] = useState("");
  const [preview, setPreview] = useState<ProxyImportView>();
  const [result, setResult] = useState<ProxyImportView>();
  const [phase, setPhase] = useState<Phase>("input");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [tab, setTab] = useState<"input" | "preview">("input");
  const previewSequence = useRef(0);
  const commitSequence = useRef(0);

  const validCount = preview?.entries.filter((entry) => entry.status === "valid").length ?? 0;
  const skippedCount = preview?.entries.filter((entry) => entry.status === "duplicate").length ?? 0;
  const rejectedCount = preview?.entries.filter((entry) => entry.status === "invalid").length ?? 0;

  async function runPreview() {
    if (pending) return;
    if (!content.trim()) {
      setError(new Error("请先粘贴代理节点内容。"));
      return;
    }
    const sequence = ++previewSequence.current;
    const submitted = content;
    setPending(true);
    setError(undefined);
    setPreview(undefined);
    setResult(undefined);
    setPhase("input");
    try {
      const result = await proxyImportsApi.preview(submitted);
      // 内容在请求期间被修改时，旧预览不能成为当前内容的提交依据。
      if (sequence !== previewSequence.current) return;
      setPreview(result);
      setPhase("preview");
      setTab("preview");
    } catch (failure) {
      if (sequence !== previewSequence.current) return;
      setError(failure);
    } finally {
      if (sequence === previewSequence.current) setPending(false);
    }
  }

  async function commit() {
    if (pending || !preview || validCount === 0) return;
    const sequence = ++commitSequence.current;
    setPending(true);
    setError(undefined);
    try {
      const committed = await proxyImportsApi.commit(content);
      await client.invalidateQueries({ queryKey: queryKeys.egressProxies });
      await client.invalidateQueries({ queryKey: queryKeys.upstreams });
      if (sequence !== commitSequence.current) return;
      setResult(committed);
      setPhase("done");
      setTab("preview");
    } catch (failure) {
      if (sequence === commitSequence.current) setError(failure);
    } finally {
      if (sequence === commitSequence.current) setPending(false);
    }
  }

  return (
    <>
      <PageHeader
        title="粘贴导入节点"
        description="支持 Raw URI 多行、Base64 编码的整段文本与 Clash YAML；解析后可先预览有效、重复和拒绝条目，再提交导入。"
        actions={
          <Link className="button button-secondary rounded-xl" to="/system/proxy#profiles">
            返回添加的代理
          </Link>
        }
      />
      <SegmentedSwitch label="粘贴导入视图" className="segmented-switch editor-tabs">
        <button type="button" aria-pressed={tab === "input"} onClick={() => setTab("input")}>
          粘贴内容
        </button>
        <button type="button" aria-pressed={tab === "preview"} onClick={() => setTab("preview")}>
          解析预览
        </button>
      </SegmentedSwitch>
      <section
        className={`surface-card editor-tab-panel${tab === "input" ? " is-active" : ""}`}
        aria-labelledby="import-input-heading"
      >
        <div className="panel-heading">
          <div>
            <h2 id="import-input-heading">粘贴内容</h2>
            <p className="muted">
              一行一个 Raw URI，或粘贴 Base64/Clash 整段；空行与注释行会跳过。
            </p>
          </div>
        </div>
        <div className="grid gap-3 px-5 pb-5">
          <label className="field">
            <span>代理节点内容</span>
            <textarea
              className="input rounded-xl font-mono text-xs"
              rows={11}
              value={content}
              readOnly={pending && phase === "preview"}
              aria-busy={pending && phase === "preview"}
              onChange={(event) => {
                if (pending && phase === "preview") return;
                // 失效在途预览：允许立即重新发起，旧响应按序号丢弃。
                previewSequence.current += 1;
                commitSequence.current += 1;
                setPending(false);
                setContent(event.target.value);
                setError(undefined);
                setPreview(undefined);
                setResult(undefined);
                setPhase("input");
              }}
              aria-label="粘贴代理节点内容"
              placeholder={"vless://…\nsocks5://…\n# 也可以粘贴 Base64 或 Clash YAML"}
              spellCheck={false}
            />
          </label>
          <p className="muted max-w-[72ch] text-xs">
            支持 vless、vmess、ss、trojan、http、https 与 socks5；Base64 支持标准/URL-safe 与有无
            padding。Clash 只读取 proxies 数组。
          </p>
        </div>
        {phase === "input" && <FieldFailure error={error} />}
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 pb-4">
          <Button
            variant="secondary"
            disabled={pending || !content.trim()}
            onClick={() => void runPreview()}
          >
            {pending && phase === "input" ? "预览中…" : "预览解析"}
          </Button>
          <p className="muted text-xs">预览不会写库，提交只导入有效且不重复的节点。</p>
        </div>
      </section>
      <section
        className={`surface-card editor-tab-panel${tab === "preview" ? " is-active" : ""}`}
        aria-labelledby="import-preview-heading"
      >
        <div className="panel-heading">
          <div>
            <h2 id="import-preview-heading">解析预览</h2>
            <p className="muted">
              {preview
                ? `格式 ${preview.format} · 共 ${preview.entries.length} 条`
                : "粘贴内容并预览后，这里显示每个节点的安全摘要。"}
            </p>
          </div>
          <div className="panel-controls">
            {phase === "preview" && (
              <Button disabled={pending || validCount === 0} onClick={() => void commit()}>
                {pending ? "导入中…" : "提交导入"}
              </Button>
            )}
            {phase === "done" && (
              <Button onClick={() => void navigate("/system/proxy#profiles")}>完成</Button>
            )}
          </div>
        </div>
        <div className="grid gap-4 px-5 pb-5">
          {phase !== "input" && <FieldFailure error={error} />}
          {result && (
            <p role="status">
              <StatusBadge tone="success">导入完成</StatusBadge>
              {` 新增 ${result.imported ?? 0} · 跳过 ${result.skipped ?? 0} · 拒绝 ${result.rejected ?? 0}`}
            </p>
          )}
          {preview && !result && (
            <p role="status">
              <StatusBadge tone="neutral">{`格式 ${preview.format}`}</StatusBadge>
              {` 有效 ${validCount} · 重复 ${skippedCount} · 拒绝 ${rejectedCount}`}
            </p>
          )}
          {result || preview ? (
            <PreviewEntries result={result ?? preview!} />
          ) : (
            <EmptyState compact title="尚未解析">
              在「粘贴内容」中放入 Raw URI、Base64 或 Clash YAML，然后点击预览解析。
            </EmptyState>
          )}
          {result && <p className="muted text-xs">新增出站代理默认停用，需要管理员显式启用。</p>}
        </div>
      </section>
    </>
  );
}
