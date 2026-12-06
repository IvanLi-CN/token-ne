import { formatMoney, Money } from "../../components/price";
import { Tooltip } from "../../components/tooltip";
import type { SourceModel } from "../../lib/api";
import { formatTime } from "../../lib/format";

type CatalogRowProps = {
  row: SourceModel;
  checked: boolean;
  busy: boolean;
  onStart: () => void;
  onExtend: () => void;
  onToggle: () => void;
};

export function CatalogRow({ row, checked, busy, onStart, onExtend, onToggle }: CatalogRowProps) {
  return (
    <li className="price-row">
      <div className="price-identity">
        <div className="price-row-head">
          <Tooltip content={row.source_model_id}>
            <code className="price-row-id">{row.source_model_id}</code>
          </Tooltip>
          <span className="price-row-meta">
            {row.vendor || "未知供应商"} ·{" "}
            {row.released_at ? formatTime(row.released_at) : "发布日期未提供"}
            {row.deprecated_at ? ` · 弃用 ${formatTime(row.deprecated_at)}` : ""}
          </span>
        </div>
        <div className="price-row-badges">
          <span className="mode-chip">按量</span>
          {row.web_search_usd_per_call != null && <span className="mode-chip">按次</span>}
        </div>
      </div>
      <div className="price-groups">
        <dl className="price-group">
          <dt>按量 · 输入</dt>
          <dd>
            <span>基础</span>
            <Money value={row.billing.input_usd_per_mtok} label="输入价格" />
          </dd>
          <dd>
            <span>缓存读</span>
            <Money value={row.billing.cached_input_usd_per_mtok} label="缓存读取价格" />
          </dd>
          <dd>
            <span>缓存写</span>
            {row.cache_write_1h_usd_per_mtok != null ? (
              <Tooltip content="5 分钟 / 1 小时">
                <span className="price-num">
                  {formatMoney(row.billing.cache_write_usd_per_mtok) ?? "—"} /{" "}
                  {formatMoney(row.cache_write_1h_usd_per_mtok)}
                </span>
              </Tooltip>
            ) : (
              <Money value={row.billing.cache_write_usd_per_mtok} label="缓存写入价格" />
            )}
          </dd>
          <dd>
            <span>音频</span>
            <Money value={row.billing.audio_input_usd_per_mtok} label="音频输入价格" />
          </dd>
          <dd>
            <span>图像</span>
            <Money value={row.billing.image_input_usd_per_mtok} label="图像输入价格" />
          </dd>
          <dd>
            <span>缓存图像</span>
            <Money value={row.billing.cached_image_input_usd_per_mtok} label="缓存图像输入价格" />
          </dd>
        </dl>
        <dl className="price-group">
          <dt>按量 · 输出</dt>
          <dd>
            <span>基础</span>
            <Money value={row.billing.output_usd_per_mtok} label="输出价格" />
          </dd>
          <dd>
            <span>推理</span>
            <Money value={row.billing.reasoning_usd_per_mtok} label="推理价格" />
          </dd>
          <dd>
            <span>音频</span>
            <Money value={row.billing.audio_output_usd_per_mtok} label="音频输出价格" />
          </dd>
          <dd>
            <span>图像</span>
            <Money value={row.billing.image_output_usd_per_mtok} label="图像输出价格" />
          </dd>
        </dl>
        <dl className="price-group">
          <dt>按次</dt>
          {row.web_search_usd_per_call != null ? (
            <dd>
              <span>网页搜索</span>
              <span className="price-num">{formatMoney(row.web_search_usd_per_call)} / 次</span>
            </dd>
          ) : (
            <dd>
              <span className="price-missing">无按次费用</span>
            </dd>
          )}
        </dl>
        <dl className="price-group">
          <dt>阶梯</dt>
          {row.billing.tiers && row.billing.tiers.length > 0 ? (
            row.billing.tiers.map((tier) => (
              <dd key={tier.threshold_tokens}>
                <span>≥ {tier.threshold_tokens.toLocaleString()}</span>
                <span className="tier-items">
                  {formatMoney(tier.input_usd_per_mtok) ?? "—"} /{" "}
                  {formatMoney(tier.output_usd_per_mtok) ?? "—"}
                </span>
              </dd>
            ))
          ) : (
            <dd>
              <span className="price-missing">无阶梯</span>
            </dd>
          )}
        </dl>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={`${checked ? "不再保留为全局模型" : "保留为全局模型"} ${row.source_model_id}`}
        className={`switch${checked ? " is-on" : ""}`}
        disabled={busy}
        onPointerDown={(event) => {
          event.preventDefault();
          onStart();
        }}
        onPointerEnter={onExtend}
        onClick={(event) => {
          if (event.detail === 0) onToggle();
        }}
      >
        <span className="switch-thumb" aria-hidden="true" />
      </button>
      {row.price_note && <p className="price-row-note">{row.price_note}</p>}
    </li>
  );
}
