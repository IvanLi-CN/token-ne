import type { Billing, PriceTier } from "../lib/api";
import { formatMoney } from "../lib/format";
import { Tooltip } from "./tooltip";

export { formatMoney };

export function MissingPrice({ label }: { label: string }) {
  return (
    <Tooltip content={`${label}未提供`}>
      <span className="price-missing" role="img" aria-label={`${label}未提供`}>
        —
      </span>
    </Tooltip>
  );
}

export function Money({ value, label }: { value: number | null | undefined; label: string }) {
  const text = formatMoney(value);
  return text === null ? <MissingPrice label={label} /> : <span className="price-num">{text}</span>;
}

export function AudioMoney({ billing }: { billing: Billing }) {
  const input = formatMoney(billing.audio_input_usd_per_mtok);
  const output = formatMoney(billing.audio_output_usd_per_mtok);
  if (input === null && output === null) return <MissingPrice label="音频价格" />;
  return (
    <span className="price-num price-secondary">
      {input ?? "—"} <span className="price-sep">/</span> {output ?? "—"}
    </span>
  );
}

export function ImageMoney({ billing }: { billing: Billing }) {
  const input = formatMoney(billing.image_input_usd_per_mtok);
  const cached = formatMoney(billing.cached_image_input_usd_per_mtok);
  const output = formatMoney(billing.image_output_usd_per_mtok);
  if (input === null && cached === null && output === null)
    return <MissingPrice label="图像价格" />;
  return (
    <span className="price-num price-secondary">
      {input ?? "—"} <span className="price-sep">/</span> {cached ?? "—"}{" "}
      <span className="price-sep">/</span> {output ?? "—"}
    </span>
  );
}

export function TierPrices({ tiers }: { tiers: PriceTier[] | undefined }) {
  if (!tiers || tiers.length === 0) return <MissingPrice label="阶梯价格" />;
  return (
    <div className="tier-list">
      {tiers.map((tier) => (
        <div className="tier-line" key={tier.threshold_tokens}>
          <span className="tier-threshold">≥{tier.threshold_tokens.toLocaleString()}</span>
          <span className="price-num price-secondary">
            {formatMoney(tier.input_usd_per_mtok) ?? "—"} <span className="price-sep">/</span>{" "}
            {formatMoney(tier.output_usd_per_mtok) ?? "—"}
          </span>
        </div>
      ))}
    </div>
  );
}
