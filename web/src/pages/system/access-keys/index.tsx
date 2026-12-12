import { PageTitle } from "../../../components/primitives";
import KeysPage from "../../../features/keys/page";
import SystemAPIKeysPage from "../../../features/system-api-keys/page";
import { useCardAnchorScroll } from "../../../lib/card-anchor";

/**
 * The 访问密钥 page follows the same shape as Cores, 代理 and 模型: one parent
 * page with in-page sections, and the system tree's child links are anchors.
 */
export default function AccessKeysPage() {
  useCardAnchorScroll(true);
  return (
    <>
      <PageTitle title="访问密钥" />
      <SystemAPIKeysPage embedded anchorId="system-api-keys" />
      <KeysPage embedded anchorId="downstream-keys" />
    </>
  );
}
