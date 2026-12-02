import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toCompanionError } from "../../core/errors";
import { EMPTY_FILTERS, filterListings, type HubListing, type MarketFilters, type MarketPage } from "../../core/market";
import type { HubProject } from "../../core/schemas";
import type { CompanionRuntime } from "../app";
import { ErrorNotice, formatPrice, formatRate, Loading, useHijack } from "./common";

function describe(error: unknown, source: "hub" | "flow") {
  const mapped = toCompanionError(error, source);
  return { message: mapped.message, recovery: mapped.recovery };
}

function numericInput(value: string): number | null {
  if (!value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function splitModels(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/[,，、\s]+/)
        .map((part) => part.trim())
        .filter((part) => part.length > 0),
    ),
  ];
}

export function MarketView({
  runtime,
  onFlowStarted,
}: {
  runtime: CompanionRuntime;
  onFlowStarted: () => void;
}) {
  const [searchInput, setSearchInput] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState<MarketFilters>(EMPTY_FILTERS);
  const [data, setData] = useState<MarketPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ message: string; recovery: string } | null>(null);
  const [setupListing, setSetupListing] = useState<HubListing | null>(null);
  const hijack = useHijack(runtime);
  const requestId = useRef(0);

  useEffect(() => {
    if (hijack.listing) setSetupListing(hijack.listing);
  }, [hijack.listing, hijack.seq]);

  const load = useCallback(
    async (force: boolean) => {
      const id = requestId.current + 1;
      requestId.current = id;
      setLoading(true);
      setData(null);
      setError(null);
      try {
        const result = await runtime.hub.market({ search: query, page }, { force });
        if (requestId.current === id) setData(result);
      } catch (failure) {
        if (requestId.current === id) {
          setData(null);
          setError(describe(failure, "hub"));
        }
      } finally {
        if (requestId.current === id) setLoading(false);
      }
    },
    [runtime, query, page],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const visible = useMemo(
    () => (data ? filterListings(data.listings, filters) : []),
    [data, filters],
  );

  const submitSearch = (event: FormEvent) => {
    event.preventDefault();
    const next = searchInput.trim();
    if (next === query && page === 1) {
      void load(true);
      return;
    }
    setPage(1);
    setQuery(next);
  };

  return (
    <div className="tnx-section">
      <form className="tnx-section" onSubmit={submitSearch}>
        <div className="tnx-field">
          <label className="tnx-label" htmlFor="tnx-market-search">
            HUB 市场搜索
          </label>
          <div className="tnx-actions">
            <input
              id="tnx-market-search"
              className="tnx-input"
              value={searchInput}
              placeholder="渠道名称、模型或关键词"
              onChange={(event) => setSearchInput(event.target.value)}
            />
            <button className="tnx-button tnx-button--primary" type="submit">
              搜索
            </button>
            <button
              className="tnx-button"
              type="button"
              disabled={loading}
              onClick={() => void load(true)}
            >
              刷新
            </button>
          </div>
        </div>
        <div className="tnx-filters">
          <div className="tnx-field">
            <label className="tnx-label" htmlFor="tnx-filter-model">
              模型包含
            </label>
            <input
              id="tnx-filter-model"
              className="tnx-input"
              value={filters.model}
              onChange={(event) => setFilters({ ...filters, model: event.target.value })}
            />
          </div>
          <div className="tnx-field">
            <label className="tnx-label" htmlFor="tnx-filter-client">
              客户端限制包含
            </label>
            <input
              id="tnx-filter-client"
              className="tnx-input"
              value={filters.client}
              onChange={(event) => setFilters({ ...filters, client: event.target.value })}
            />
          </div>
          <div className="tnx-field">
            <label className="tnx-label" htmlFor="tnx-filter-price">
              最高输入价格（HUB 单位）
            </label>
            <input
              id="tnx-filter-price"
              className="tnx-input"
              inputMode="decimal"
              defaultValue={filters.maxPrice ?? ""}
              onChange={(event) =>
                setFilters({ ...filters, maxPrice: numericInput(event.target.value) })
              }
            />
          </div>
          <div className="tnx-field">
            <label className="tnx-label" htmlFor="tnx-filter-rate">
              最低成功率（%）
            </label>
            <input
              id="tnx-filter-rate"
              className="tnx-input"
              inputMode="decimal"
              defaultValue={filters.minSuccessRate ?? ""}
              onChange={(event) =>
                setFilters({ ...filters, minSuccessRate: numericInput(event.target.value) })
              }
            />
          </div>
        </div>
        <label className="tnx-check">
          <input
            type="checkbox"
            checked={filters.freeOnly}
            onChange={(event) => setFilters({ ...filters, freeOnly: event.target.checked })}
          />
          只看免费渠道
        </label>
      </form>

      {error ? <ErrorNotice message={error.message} recovery={error.recovery} /> : null}
      {loading && !data ? <Loading label="正在读取 HUB 市场…" /> : null}

      {setupListing ? (
        <ListingSetup
          key={hijack.listing ? `hub-${hijack.seq}` : setupListing.id}
          runtime={runtime}
          listing={setupListing}
          initialProjectId={hijack.projectId ?? ""}
          onCancel={() => {
            runtime.hijack.clearSetup();
            setSetupListing(null);
          }}
          onFlowStarted={() => {
            runtime.hijack.clearSetup();
            onFlowStarted();
          }}
        />
      ) : null}

      {data ? (
        <div className="tnx-meta" role="status">
          第 {data.page} 页 · 本页 {data.listings.length} 条
          {data.total !== null ? ` · 总计 ${data.total}` : ""}
          {data.totalPages !== null ? ` · 共 ${data.totalPages} 页` : ""}
          {data.skipped > 0 ? ` · ${data.skipped} 条字段不可识别已跳过` : ""}
        </div>
      ) : null}

      {data && data.listings.length === 0 ? (
        <div className="tnx-empty">HUB 市场没有返回 listing。</div>
      ) : null}
      {data && data.listings.length > 0 && visible.length === 0 ? (
        <div className="tnx-empty">当前筛选条件下没有匹配的 listing。</div>
      ) : null}

      <div className="tnx-section">
        {visible.map((listing) => (
          <ListingCard
            key={listing.id}
            listing={listing}
            disabled={!runtime.status.writeAllowed()}
            onSelect={() => {
              runtime.hijack.clearSetup();
              setSetupListing(listing);
            }}
          />
        ))}
      </div>

      <div className="tnx-actions">
        <button
          className="tnx-button"
          type="button"
          disabled={page <= 1 || loading}
          onClick={() => setPage((value) => Math.max(1, value - 1))}
        >
          上一页
        </button>
        <span className="tnx-meta">第 {page} 页</span>
        <button
          className="tnx-button"
          type="button"
          disabled={!data?.hasNext || loading}
          onClick={() => setPage((value) => value + 1)}
        >
          下一页
        </button>
      </div>

    </div>
  );
}

function ListingCard({
  listing,
  disabled,
  onSelect,
}: {
  listing: HubListing;
  disabled: boolean;
  onSelect: () => void;
}) {
  return (
    <article className="tnx-card">
      <div className="tnx-row">
        <div>
          <div className="tnx-title-sm">{listing.name}</div>
          <div className="tnx-meta tnx-mono">listing {listing.id}</div>
        </div>
        <span className="tnx-badge">
          {listing.free === true ? "免费" : listing.free === false ? "付费" : "免费状态未知"}
        </span>
      </div>
      <div className="tnx-meta">模型：{listing.models?.join("、") ?? "未知"}</div>
      <div className="tnx-meta">价格：{formatPrice(listing)}</div>
      <div className="tnx-meta">成功率：{formatRate(listing.successRate)}</div>
      <div className="tnx-meta">
        客户端限制：{listing.clientRestrictions?.join("、") ?? "未知"}
      </div>
      {listing.channelIds ? (
        <div className="tnx-meta tnx-mono">channel IDs：{listing.channelIds.join(", ")}</div>
      ) : null}
      <div className="tnx-actions">
        <button
          className="tnx-button tnx-button--primary"
          type="button"
          disabled={disabled}
          title={disabled ? "当前 HUB 版本不允许写入" : undefined}
          onClick={onSelect}
        >
          创建 token-ne 上游
        </button>
      </div>
    </article>
  );
}

function ListingSetup({
  runtime,
  listing,
  initialProjectId,
  onCancel,
  onFlowStarted,
}: {
  runtime: CompanionRuntime;
  listing: HubListing;
  initialProjectId: string;
  onCancel: () => void;
  onFlowStarted: () => void;
}) {
  const [projects, setProjects] = useState<HubProject[] | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [projectId, setProjectId] = useState(initialProjectId);
  const [manualProject, setManualProject] = useState(false);
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [modelText, setModelText] = useState("");
  const [error, setError] = useState<{ message: string; recovery: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    runtime.hub
      .listProjects()
      .then((rows) => {
        if (!cancelled) setProjects(rows);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        setProjects([]);
        setProjectError(describe(failure, "hub").message);
      });
    return () => {
      cancelled = true;
    };
  }, [runtime]);

  const modelIds = listing.models ? selectedModels : splitModels(modelText);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    if (modelIds.length === 0) {
      setError({
        message: "至少选择一个要固定到 profile 的 HUB 模型 ID。",
        recovery: "勾选 listing 的模型，或按逗号分隔填写 HUB 模型 ID 后再继续。",
      });
      return;
    }
    try {
      runtime.companion.selectListing(listing, projectId, modelIds);
      onFlowStarted();
    } catch (failure) {
      setError(describe(failure, "flow"));
    }
  };

  return (
    <form className="tnx-card tnx-card--muted tnx-section" onSubmit={submit}>
      <div className="tnx-title-sm">创建上游准备：{listing.name}</div>
      <div className="tnx-field">
        <label className="tnx-label" htmlFor="tnx-project">
          HUB 项目
        </label>
        {projects && projects.length > 0 ? (
          <>
            {!manualProject ? (
              <select
                id="tnx-project"
                className="tnx-select"
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
              >
                <option value="">选择项目</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}（{project.id}）
                  </option>
                ))}
                {projectId && !projects.some((project) => project.id === projectId) ? (
                  <option value={projectId}>当前 HUB 项目（{projectId}）</option>
                ) : null}
              </select>
            ) : (
              <input
                id="tnx-project"
                className="tnx-input"
                value={projectId}
                placeholder="HUB 项目 ID"
                onChange={(event) => setProjectId(event.target.value)}
              />
            )}
            <label className="tnx-check">
              <input
                type="checkbox"
                checked={manualProject}
                onChange={(event) => setManualProject(event.target.checked)}
              />
              找不到项目？手动填写项目 ID
            </label>
          </>
        ) : (
          <input
            id="tnx-project"
            className="tnx-input"
            value={projectId}
            placeholder="HUB 项目 ID"
            onChange={(event) => setProjectId(event.target.value)}
          />
        )}
        {projectError ? (
          <div className="tnx-notice tnx-warning" role="status">
            {projectError} 请在 HUB 项目页面的 URL 中复制项目 ID 并手动填写。
          </div>
        ) : null}
      </div>

      <div className="tnx-field">
        <span className="tnx-label">固定到 profile 的 HUB 模型 ID</span>
        {listing.models ? (
          <div>
            {listing.models.map((modelId) => (
              <label className="tnx-check" key={modelId}>
                <input
                  type="checkbox"
                  checked={selectedModels.includes(modelId)}
                  onChange={(event) =>
                    setSelectedModels((current) =>
                      event.target.checked
                        ? [...current, modelId]
                        : current.filter((entry) => entry !== modelId),
                    )
                  }
                />
                <span className="tnx-mono">{modelId}</span>
              </label>
            ))}
          </div>
        ) : (
          <>
            <input
              id="tnx-models"
              className="tnx-input"
              value={modelText}
              placeholder="无法从 listing 读到模型时，用逗号分隔填写 HUB 模型 ID"
              onChange={(event) => setModelText(event.target.value)}
            />
            <div className="tnx-meta">
              HUB 没有返回该 listing 的模型；必须显式填写并固定，脚本不会猜测。
            </div>
          </>
        )}
      </div>

      {error ? <ErrorNotice message={error.message} recovery={error.recovery} /> : null}
      <div className="tnx-actions">
        <button className="tnx-button tnx-button--primary" type="submit">
          下一步：创建 HUB LLM Key
        </button>
        <button className="tnx-button tnx-button--ghost" type="button" onClick={onCancel}>
          取消
        </button>
      </div>
    </form>
  );
}
