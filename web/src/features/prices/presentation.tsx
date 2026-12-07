import type { Billing } from "../../lib/api";
import { formatPrice } from "../../lib/format";

export function BillingCell({ billing }: { billing: Billing | null | undefined }) {
  if (!billing) return <span className="muted">无价格</span>;
  const rows: Array<[string, number | null | undefined]> = [
    ["输入", billing.input_usd_per_mtok],
    ["缓存", billing.cached_input_usd_per_mtok],
    ["缓存写", billing.cache_write_usd_per_mtok],
    ["音频入", billing.audio_input_usd_per_mtok],
    ["音频出", billing.audio_output_usd_per_mtok],
    ["推理", billing.reasoning_usd_per_mtok],
    ["图像入", billing.image_input_usd_per_mtok],
    ["缓存图像", billing.cached_image_input_usd_per_mtok],
    ["图像出", billing.image_output_usd_per_mtok],
    ["输出", billing.output_usd_per_mtok],
  ];
  return (
    <div className="grid gap-0.5 text-xs">
      {rows.map(([label, price]) => (
        <span key={label}>
          {label} {formatPrice(price)}
        </span>
      ))}
      {(billing.tiers ?? []).map((tier) => (
        <span key={tier.threshold_tokens} className="muted">
          ≥{tier.threshold_tokens.toLocaleString()} tokens：入{" "}
          {formatPrice(tier.input_usd_per_mtok)} / 出 {formatPrice(tier.output_usd_per_mtok)}
        </span>
      ))}
    </div>
  );
}
