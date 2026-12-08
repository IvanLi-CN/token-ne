import { useQuery } from "@tanstack/react-query";
import { queryKeys } from "../../lib/query-client";
import { modelsApi } from "../models/api";
import { errorMessage } from "../models/management";
import { PriceSourceCatalogSection } from "../price-sync/catalog";
import { upstreamsApi } from "../upstreams/api";
import { PriceLedgerScopesSection } from "./ledger-scopes";

function PriceSections() {
  const models = useQuery({
    queryKey: queryKeys.models,
    queryFn: ({ signal }) => modelsApi.list(signal),
  });
  const upstreams = useQuery({
    queryKey: queryKeys.upstreams,
    queryFn: ({ signal }) => upstreamsApi.list(signal),
  });
  const error = models.isError
    ? errorMessage(models.error)
    : upstreams.isError
      ? errorMessage(upstreams.error)
      : undefined;
  return (
    <section id="prices" className="anchor-card flex flex-col gap-6">
      <div className="panel-heading">
        <div>
          <h2>价格</h2>
          <p className="muted">
            价格按共享台账作用域只读展示；价格与时间轴的编辑在模型编辑页的台账编辑器中完成。
          </p>
        </div>
      </div>
      <PriceSourceCatalogSection />
      <PriceLedgerScopesSection
        models={models.data}
        upstreams={upstreams.data}
        loading={models.isPending || upstreams.isPending}
        error={error}
        onRetry={() => {
          void models.refetch();
          void upstreams.refetch();
        }}
      />
    </section>
  );
}

export default function PriceSection() {
  return <PriceSections />;
}
