import type { ReactNode } from "react";
import { EmptyState, Spinner, StatusBadge } from "../../components/primitives";
import { features as featureKeys } from "../../lib/features";
import { FeatureError, FeatureSwitch, useFeatures } from "../features/feature-switch";

/**
 * The stable local entry for the price-sync feature. The card and switch stay
 * mounted whether the feature is enabled or disabled; only the feature content
 * inside is conditional.
 */
export function PriceSyncFeatureCard({ children }: { children: ReactNode }) {
  const query = useFeatures();
  const feature = query.data?.find((item) => item.key === featureKeys.priceSync);
  if (query.isPending) {
    return (
      <section className="surface-card">
        <Spinner label="正在加载价格同步设置" />
      </section>
    );
  }
  if (query.isError) {
    return (
      <section className="surface-card">
        <FeatureError error={query.error} onRetry={() => void query.refetch()} />
      </section>
    );
  }
  if (!feature) {
    return (
      <section className="surface-card">
        <EmptyState title="价格同步不可用">部署没有注册 prices.sync 功能。</EmptyState>
      </section>
    );
  }
  return (
    <>
      <section className="surface-card" aria-labelledby="price-sync-feature">
        <div className="panel-heading">
          <div>
            <h2 id="price-sync-feature">价格同步</h2>
            <p className="muted">{feature.description}</p>
          </div>
          <div className="flex items-center gap-3">
            <StatusBadge tone={feature.enabled ? "success" : "warning"}>
              {feature.enabled ? "已开启" : "已关闭"}
            </StatusBadge>
            <FeatureSwitch feature={feature} />
          </div>
        </div>
        {!feature.enabled && (
          <p className="muted px-5 pb-5 text-sm">
            价格同步已关闭；手动维护全局与上游价格档案仍然可用，已有同步标记、报价批次和价格修订保留。
          </p>
        )}
      </section>
      {feature.enabled && children}
    </>
  );
}
