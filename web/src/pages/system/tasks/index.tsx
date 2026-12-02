import { PageTitle } from "../../../components/primitives";
import { ScheduledTasksSection } from "../../../features/tasks/tasks";

export default function SystemTasksPage() {
  return (
    <>
      <PageTitle title="计划任务" />
      <ScheduledTasksSection />
    </>
  );
}
