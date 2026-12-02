import { PageTitle } from "../../../components/primitives";
import { ProfileSection } from "../../../features/proxy/profiles";
import { SubscriptionSection } from "../../../features/proxy/subscriptions";
import { useCardAnchorScroll } from "../../../lib/card-anchor";

/**
 * 系统 → 代理：订阅、添加的代理与全部代理连续显示为三段锚点区域。
 * 子导航通过 #subscriptions / #profiles / #inventory 定位。
 */
export default function SystemProxyPage() {
  useCardAnchorScroll(true);
  return (
    <>
      <PageTitle title="代理" />
      <SubscriptionSection />
      <ProfileSection />
    </>
  );
}
