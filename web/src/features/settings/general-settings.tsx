import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button, ErrorState, Spinner, StatusBadge } from "../../components/primitives";
import { SearchSelect } from "../../components/search-select";
import { settingsApi } from "../../lib/api";
import { queryKeys } from "../../lib/query-client";
import { timezoneOptions, zoneLabel, zoneOffsetLabel } from "../../lib/timezone";
import { errorMessage, FormError } from "../models/management";

const sourceNames: Record<string, string> = {
  database: "数据库",
  environment: "环境变量",
  default: "默认值",
};

/**
 * The business timezone is the single day boundary shared by the live KPI and
 * cron schedules. It deliberately does not change the process timezone (TZ),
 * which stays a deployment concern for logs and third-party code.
 */
export function GeneralSettingsCard() {
  const client = useQueryClient();
  const settings = useQuery({
    queryKey: queryKeys.generalSettings,
    queryFn: ({ signal }) => settingsApi.getGeneral(signal),
  });
  const [draft, setDraft] = useState("");
  const [saved, setSaved] = useState("");
  useEffect(() => {
    if (settings.data) setDraft(settings.data.timezone);
  }, [settings.data]);
  const save = useMutation({
    mutationFn: () => settingsApi.updateGeneral(draft),
    onSuccess: (value) => {
      client.setQueryData(queryKeys.generalSettings, value);
      setDraft(value.timezone);
      setSaved(value.timezone);
    },
  });
  if (settings.isPending) {
    return <Spinner label="正在加载常规设置" />;
  }
  if (settings.isError || !settings.data) {
    return (
      <ErrorState
        message={errorMessage(settings.error) ?? "常规设置加载失败"}
        onRetry={() => void settings.refetch()}
      />
    );
  }
  const source = settings.data.effective_source.timezone ?? "default";
  // The stored zone can be an IANA alias the browser's canonical list omits
  // (for example `US/Pacific`, or `Etc/UTC` from the container's TZ), so keep
  // the effective value selectable instead of rendering an empty field.
  const zones = [...new Set([settings.data.timezone, ...timezoneOptions()])].sort((a, b) =>
    a.localeCompare(b),
  );
  const options = zones.map((zone) => ({
    value: zone,
    label: zone,
    note: zoneOffsetLabel(zone),
  }));
  const dirty = draft !== settings.data.timezone;
  return (
    <section className="surface-card" aria-labelledby="general-settings">
      <div className="panel-heading">
        <div>
          <h2 id="general-settings">常规</h2>
          <p className="muted">
            业务时区决定实时页“今日 KPI”的日界，以及计划任务 cron 的本地点钟。它独立于容器日志使用的
            TZ 进程时区。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="section-label">生效来源</span>
          <StatusBadge tone={source === "database" ? "success" : "neutral"}>
            {sourceNames[source] ?? source}
          </StatusBadge>
        </div>
      </div>
      <div className="grid gap-4 px-6 pb-6">
        <div className="field max-w-sm">
          <label htmlFor="business-timezone">业务时区</label>
          <SearchSelect
            id="business-timezone"
            label="业务时区"
            value={draft}
            options={options}
            searchPlaceholder="搜索时区"
            onChange={(value) => {
              setDraft(value);
              setSaved("");
              save.reset();
            }}
            disabled={save.isPending}
          />
          <small className="muted">
            {draft ? zoneLabel(draft) : "选择一个 IANA 地区"}；
            保存后立即生效，历史日桶会按新时区重算。
          </small>
        </div>
        <FormError error={save.error} />
        {saved && (
          <p role="status" className="text-sm text-[var(--success)]">
            已保存业务时区：{zoneLabel(saved)}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="muted text-xs">
            切换时区会重算所有启用任务的下一运行时刻；不会改变环境变量提供的部署默认值。
          </p>
          <Button type="button" disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
            {save.isPending ? "保存中…" : "保存业务时区"}
          </Button>
        </div>
      </div>
    </section>
  );
}
