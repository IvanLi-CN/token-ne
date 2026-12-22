import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { Button, PageTitle, StatusBadge } from "../../components/primitives";
import { formatTime } from "../../lib/format";
import { queryKeys } from "../../lib/query-client";
import { OneTimeSecret } from "../keys/one-time-secret";
import {
  ActionGroup,
  DangerAction,
  Editor,
  errorMessage,
  Field,
  FormError,
} from "../models/management";
import { ManagementTable } from "../models/management-table";
import {
  type CreatedSystemAPIKey,
  type SystemAPIKey,
  type SystemAPIKeyScope,
  systemAPIKeysApi,
} from "./api";

const allScopes: { value: SystemAPIKeyScope; label: string; hint: string }[] = [
  { value: "upstreams:write", label: "upstreams:write", hint: "创建上游" },
  { value: "upstreams:read", label: "upstreams:read", hint: "读取上游与来源" },
  { value: "models:fetch", label: "models:fetch", hint: "读取上游模型目录" },
  { value: "conversations:write", label: "conversations:write", hint: "上报 OMP 会话元数据" },
];

function KeyEditor({
  onClose,
  onSecret,
}: {
  onClose: () => void;
  onSecret: (secret: string) => void;
}) {
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<SystemAPIKeyScope[]>(allScopes.map((scope) => scope.value));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const dirty =
    name !== "" ||
    scopes.length !== allScopes.length ||
    allScopes.some((scope) => !scopes.includes(scope.value));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || scopes.length === 0) return;
    setPending(true);
    setError(undefined);
    try {
      const result: CreatedSystemAPIKey = await systemAPIKeysApi.create({ name, scopes });
      onSecret(result.key);
      onClose();
    } catch (failure) {
      setError(failure);
    } finally {
      setPending(false);
    }
  }

  return (
    <Editor
      title="创建系统 API Key"
      description="脚本或自动化以 Bearer 调用管理 API。明文只显示一次，服务端只保存哈希。"
      onClose={onClose}
      pending={pending}
      dirty={dirty}
    >
      <form onSubmit={submit} className="flex flex-col gap-5">
        <fieldset disabled={pending} className="flex flex-col gap-5">
          <Field label="名称">
            <input
              className="input rounded-xl"
              name="name"
              required
              maxLength={128}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          <fieldset className="field">
            <legend>Scopes</legend>
            <div className="flex flex-col gap-2">
              {allScopes.map((scope) => (
                <label key={scope.value} className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    checked={scopes.includes(scope.value)}
                    onChange={(event) =>
                      setScopes((current) =>
                        event.target.checked
                          ? [...current, scope.value]
                          : current.filter((value) => value !== scope.value),
                      )
                    }
                  />
                  <span>
                    <span className="font-mono">{scope.label}</span>
                    <span className="muted"> — {scope.hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        </fieldset>
        <FormError error={error} />
        <div className="dialog-actions">
          <Button type="submit" className="rounded-xl" disabled={pending || scopes.length === 0}>
            {pending ? "创建中…" : "创建 Key"}
          </Button>
        </div>
      </form>
    </Editor>
  );
}

function StateBadge({ keyItem }: { keyItem: SystemAPIKey }) {
  if (keyItem.revoked_at) return <StatusBadge tone="warning">已撤销</StatusBadge>;
  return <StatusBadge tone="success">有效</StatusBadge>;
}

export default function SystemAPIKeysPage({
  embedded = false,
  anchorId,
}: {
  embedded?: boolean;
  anchorId?: string;
}) {
  const client = useQueryClient();
  const keys = useQuery({
    queryKey: queryKeys.systemAPIKeys,
    queryFn: ({ signal }) => systemAPIKeysApi.list(signal),
  });
  const [editor, setEditor] = useState(false);
  const [secret, setSecret] = useState<string>();
  const refresh = async () => {
    await client.invalidateQueries({ queryKey: queryKeys.systemAPIKeys });
  };

  return (
    <>
      {!embedded && <PageTitle title="系统 API Key" />}
      <section id={anchorId} className={`surface-card${anchorId ? " anchor-card" : ""}`}>
        <div className="panel-heading">
          <div>
            <h2>管理 API 凭据</h2>
            <p className="muted">
              userscript 或自动化工具使用这些 Key 调用上游与模型发现端点。创建后无法再次查看明文。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <a className="button button-secondary" href="/hub-companion.user.js">
              安装 HUB Companion
            </a>
            <Button className="rounded-xl" onClick={() => setEditor(true)}>
              创建 Key
            </Button>
          </div>
        </div>
        <div className="px-5 pb-5">
          <ManagementTable
            caption="系统 API Key 列表"
            rows={keys.data ?? []}
            rowKey={(item) => item.id}
            rowLabel={(item) => item.name}
            loading={keys.isPending}
            error={errorMessage(keys.error)}
            onRetry={() => void keys.refetch()}
            emptyTitle="暂无系统 API Key"
            emptyDescription="创建一个 scoped Key，供 userscript 或自动化调用管理 API。"
            emptyAction={
              <Button variant="secondary" onClick={() => setEditor(true)}>
                创建第一个 Key
              </Button>
            }
            columns={[
              {
                key: "name",
                header: "名称",
                cell: (item) => <strong>{item.name}</strong>,
              },
              {
                key: "scopes",
                header: "Scopes",
                cell: (item) => (
                  <div className="flex flex-wrap gap-1">
                    {item.scopes.map((scope) => (
                      <span key={scope} className="badge">
                        <span className="font-mono">{scope}</span>
                      </span>
                    ))}
                  </div>
                ),
              },
              {
                key: "state",
                header: "状态",
                cell: (item) => <StateBadge keyItem={item} />,
              },
              {
                key: "last_used",
                header: "最后使用",
                cell: (item) => (item.last_used_at ? formatTime(item.last_used_at) : "从未"),
              },
              {
                key: "created",
                header: "创建时间",
                cell: (item) => formatTime(item.created_at),
              },
              {
                key: "actions",
                header: "操作",
                cell: (item) => (
                  <ActionGroup>
                    {item.revoked_at ? null : (
                      <DangerAction
                        label="撤销"
                        title="撤销系统 API Key"
                        description={`撤销「${item.name}」后，使用它的脚本会立即收到 401。此操作不可恢复。`}
                        action={async () => {
                          await systemAPIKeysApi.revoke(item.id);
                          await refresh();
                        }}
                      />
                    )}
                  </ActionGroup>
                ),
              },
            ]}
          />
        </div>
      </section>
      {editor && (
        <KeyEditor
          onClose={() => setEditor(false)}
          onSecret={(value) => {
            setSecret(value);
            void refresh();
          }}
        />
      )}
      {secret && <OneTimeSecret secret={secret} onDismiss={() => setSecret(undefined)} />}
    </>
  );
}
