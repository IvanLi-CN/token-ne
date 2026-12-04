import { useQuery, useQueryClient } from "@tanstack/react-query";
import { pricesApi } from "../../lib/api";
import { queryKeys } from "../../lib/query-client";
import { modelsApi } from "../models/api";
import { errorMessage } from "../models/management";
import { PriceSourceCatalogSection } from "../price-sync/catalog";
import { upstreamsApi } from "../upstreams/api";
import { PriceSyncFeatureCard } from "./feature";
import { PriceProfilesSection } from "./profiles";
import { PriceQuotesSection } from "./quotes";

function PriceSections() {
  const client = useQueryClient();
  const models = useQuery({
    queryKey: queryKeys.models,
    queryFn: ({ signal }) => modelsApi.list(signal),
  });
  const upstreams = useQuery({
    queryKey: queryKeys.upstreams,
    queryFn: ({ signal }) => upstreamsApi.list(signal),
  });
  const profiles = useQuery({
    queryKey: queryKeys.prices,
    queryFn: ({ signal }) => pricesApi.list(signal),
  });
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: queryKeys.prices }),
      client.invalidateQueries({ queryKey: queryKeys.models }),
      client.invalidateQueries({ queryKey: queryKeys.recalcBatches }),
      client.invalidateQueries({ queryKey: ["price-timeline"] }),
    ]);
  };
  const error = models.isError
    ? errorMessage(models.error)
    : upstreams.isError
      ? errorMessage(upstreams.error)
      : profiles.isError
        ? errorMessage(profiles.error)
        : undefined;
  return (
    <section id="prices" className="anchor-card flex flex-col gap-6">
      <div className="panel-heading">
        <div>
          <h2>价格</h2>
          <p className="muted">
            全局默认价格在清单中维护；这里维护上游覆盖、价格源、报价差异与应用。
          </p>
        </div>
      </div>
      <PriceSyncFeatureCard>
        <PriceSourceCatalogSection />
        <PriceQuotesSection models={models.data} upstreams={upstreams.data} onApplied={refresh} />
      </PriceSyncFeatureCard>
      <PriceProfilesSection
        models={models.data}
        profiles={profiles.data}
        upstreams={upstreams.data}
        loading={models.isPending || profiles.isPending}
        error={error}
        onRetry={() => {
          void models.refetch();
          void profiles.refetch();
          void upstreams.refetch();
        }}
        onChanged={refresh}
      />
    </section>
  );
}

export default function PriceSection() {
  return <PriceSections />;
}
