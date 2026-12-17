import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { ConfirmDialog } from "../../components/confirm-dialog";
import type { Column } from "../../components/data-table";
import { Button, Input, PageTitle, StatusBadge } from "../../components/primitives";
import { formatTime } from "../../lib/format";
import { queryKeys } from "../../lib/query-client";
import { ActionGroup, errorMessage, Field, FormError } from "../models/management";
import { ManagementTable } from "../models/management-table";
import { type UpstreamTrash, upstreamsApi } from "./api";
import { upstreamSource } from "./upstream-columns";

function RestoreAction({
  upstream,
  onRestored,
}: {
  upstream: UpstreamTrash;
  onRestored: () => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        variant="secondary"
        disabled={pending}
        onClick={() => {
          if (pending) return;
          setPending(true);
          setError(undefined);
          void upstreamsApi
            .restore(upstream.id)
            .then(onRestored)
            .catch(setError)
            .finally(() => setPending(false));
        }}
      >
        {pending ? "恢复中…" : "恢复"}
      </Button>
      <FormError error={error} />
    </div>
  );
}

function PurgeAction({
  upstream,
  onPurged,
}: {
  upstream: UpstreamTrash;
  onPurged: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const matches = confirmation === upstream.name;
  return (
    <ConfirmDialog
      trigger={<Button variant="secondary">永久删除</Button>}
      title={`永久删除 ${upstream.name}？`}
      description="永久删除不可恢复；仍被路由、价格覆盖或手工亲和引用时，服务端会拒绝并列出阻塞项。"
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setConfirmation("");
          setError(undefined);
        }
      }}
      pending={pending}
      confirmDisabled={!matches}
      confirmLabel="永久删除"
      error={errorMessage(error)}
      onConfirm={() => {
        if (pending || !matches) return;
        setPending(true);
        setError(undefined);
        void upstreamsApi
          .purge(upstream.id)
          .then(async () => {
            setOpen(false);
            await onPurged();
          })
          .catch(setError)
          .finally(() => setPending(false));
      }}
    >
      <Field label={`输入上游名称「${upstream.name}」以确认`}>
        <Input
          autoComplete="off"
          value={confirmation}
          onChange={(event) => setConfirmation(event.target.value)}
        />
      </Field>
    </ConfirmDialog>
  );
}

function trashColumns({
  onRestored,
  onPurged,
}: {
  onRestored: () => Promise<void>;
  onPurged: () => Promise<void>;
}): Column<UpstreamTrash>[] {
  return [
    {
      key: "name",
      header: "名称 / 类型",
      cell: (upstream) => (
        <div>
          <strong>{upstream.name}</strong>
          <p className="muted">{upstream.kind}</p>
        </div>
      ),
    },
    {
      key: "source",
      header: "来源",
      cell: (upstream) => {
        const source = upstreamSource(upstream);
        return (
          <div>
            <StatusBadge tone={source.tone}>{source.label}</StatusBadge>
            {source.detail && <p className="muted text-xs">{source.detail}</p>}
          </div>
        );
      },
    },
    {
      key: "archived_at",
      header: "归档时间",
      cell: (upstream) => <span className="tabular-nums">{formatTime(upstream.archived_at)}</span>,
    },
    {
      key: "archived_by",
      header: "归档人",
      cell: (upstream) => upstream.archived_by ?? "—",
    },
    {
      key: "archive_reason",
      header: "归档原因",
      cell: (upstream) => (
        <span className="block max-w-56 whitespace-normal break-words">
          {upstream.archive_reason ?? "未填写"}
        </span>
      ),
    },
    {
      key: "counts",
      header: "绑定 / 路由 / 价格",
      cell: (upstream) => (
        <span className="tabular-nums">
          {`${upstream.binding_count} / ${upstream.route_count} / ${upstream.price_override_count}`}
        </span>
      ),
    },
    {
      key: "egress",
      header: "出站代理",
      cell: (upstream) =>
        upstream.egress_proxy_names.length > 0 ? (
          <StatusBadge tone="neutral">{upstream.egress_proxy_names.join(" / ")}</StatusBadge>
        ) : (
          <span className="muted">直连</span>
        ),
    },
    {
      key: "external_references",
      header: "外部引用",
      cell: (upstream) => (
        <div>
          <StatusBadge tone={upstream.external_reference_count > 0 ? "warning" : "neutral"}>
            {upstream.external_reference_count}
          </StatusBadge>
          {upstream.external_reference_count > 0 && <p className="muted text-xs">阻止永久删除</p>}
        </div>
      ),
    },
    {
      key: "actions",
      header: "操作",
      cell: (upstream) => (
        <ActionGroup>
          <RestoreAction upstream={upstream} onRestored={onRestored} />
          <PurgeAction upstream={upstream} onPurged={onPurged} />
        </ActionGroup>
      ),
    },
  ];
}

export default function UpstreamsTrashPage() {
  const client = useQueryClient();
  const archived = useQuery({
    queryKey: queryKeys.upstreamsTrash,
    queryFn: ({ signal }) => upstreamsApi.listArchived(signal),
  });
  const refresh = async () => {
    await client.invalidateQueries({ queryKey: queryKeys.upstreams });
  };
  return (
    <>
      <PageTitle title="上游回收站" />
      <section className="surface-card">
        <div className="panel-heading">
          <div>
            <h2>已归档上游</h2>
            <p className="muted">
              归档保留配置、绑定与引用；恢复后不会自动同步目录，永久删除前必须输入上游名称。
            </p>
          </div>
          <div className="panel-controls">
            <Link className="button button-secondary rounded-xl" to="/upstreams?presentation=list">
              返回上游列表
            </Link>
          </div>
        </div>
        <div className="px-5 pb-5">
          <ManagementTable
            caption="已归档上游列表"
            captionHidden
            stickyLastColumn
            rows={archived.data ?? []}
            rowKey={(upstream) => upstream.id}
            rowLabel={(upstream) => upstream.name}
            loading={archived.isPending}
            error={errorMessage(archived.error)}
            onRetry={() => void archived.refetch()}
            emptyTitle="回收站为空"
            emptyDescription="归档的上游会出现在这里，可恢复或永久删除。"
            emptyAction={
              <Link
                className="button button-secondary rounded-xl"
                to="/upstreams?presentation=list"
              >
                返回上游列表
              </Link>
            }
            columns={trashColumns({ onRestored: refresh, onPurged: refresh })}
          />
        </div>
      </section>
    </>
  );
}
