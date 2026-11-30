import { PageTitle } from "../../components/primitives";
import SystemModelList from "../../features/models/page";
import PriceSection from "../../features/prices/page";
import { useCardAnchorScroll } from "../../lib/card-anchor";

/**
 * System → 模型: one long page whose 清单、路由、价格 sections are anchor targets.
 * The list component renders 清单 and 路由; the price section follows.
 */
export default function SystemModelsPage() {
  useCardAnchorScroll(true);
  return (
    <>
      <PageTitle title="模型" />
      <SystemModelList />
      <PriceSection />
    </>
  );
}
