import { Link, useParams } from "react-router";
import { PageTitle } from "../../../components/primitives";
import { RecalcBatchProgress } from "../../../features/prices/recalc-progress";

export default function RecalcTaskPage() {
  const { batch_id: batchID } = useParams();
  return (
    <>
      <PageTitle title="重算任务" />
      <section className="surface-card p-5">
        <div className="panel-heading">
          <div>
            <h2>费用重算任务</h2>
            <p className="muted">模型归属更正或价格时间轴变更后创建的后台重算批次。</p>
          </div>
          <Link className="button button-secondary" to="/system/tasks">
            返回计划任务
          </Link>
        </div>
        {batchID ? (
          <RecalcBatchProgress batchId={batchID} detail />
        ) : (
          <p className="field-error">缺少重算任务 ID。</p>
        )}
      </section>
    </>
  );
}
