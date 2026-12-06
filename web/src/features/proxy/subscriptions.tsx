import * as Popover from "@radix-ui/react-popover";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import {
  Button,
  EmptyState,
  ErrorState,
  Spinner,
  StatusBadge,
  Switch,
} from "../../components/primitives";
import { formatTime } from "../../lib/format";
import { queryKeys } from "../../lib/query-client";
import { useBusinessTimezone } from "../../lib/timezone";
import { DangerAction, errorMessage } from "../models/management";
import { cronLabel } from "../schedule/cron";
import { type ProxySubscription, proxySubscriptionsApi } from "./api";

async function copyText(value: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      // Fall through to the legacy selection path.
    }
  }
  const field = document.createElement("textarea");
  field.value = value;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.opacity = "0";
  document.body.append(field);
  field.select();
  const copied = document.execCommand("copy");
  field.remove();
  if (!copied) throw new Error("clipboard unavailable");
}

/**
 * The list carries a domain-masked URL. Clicking or keyboard-focusing the masked
 * link opens a small interactive panel; the full URL is fetched only then and stays
 * selectable/copyable without turning the table cell into a form.
 */
function SubscriptionURL({ subscription }: { subscription: ProxySubscription }) {
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<unknown>();
  const closeTimer = useRef<number | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const openRef = useRef(false);
  // 指针悬停打开时不抢焦点；键盘聚焦打开时让内容接管焦点。
  const pointerOpen = useRef(false);
  // Radix 关闭后会把焦点还给 trigger；用一次性标记避免 onFocus 重新打开。
  const suppressFocusOpen = useRef(false);
  const pointerClose = useRef(false);
  // A pointer/focus dismissal outside does not restore focus, so it must not
  // leave the one-shot flag armed for the next deliberate Tab stop.
  const outsideClose = useRef(false);

  function cancelClose() {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }
  function scheduleClose() {
    cancelClose();
    closeTimer.current = window.setTimeout(() => {
      pointerClose.current = true;
      closePanel();
    }, 150);
  }
  useEffect(
    () => () => {
      if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    },
    [],
  );

  async function ensureFull(): Promise<string> {
    if (full) return full;
    if (busy) throw new Error("正在读取完整 URL");
    setBusy(true);
    setError(undefined);
    try {
      const result = await proxySubscriptionsApi.revealURL(subscription.id);
      setFull(result.url);
      return result.url;
    } catch (failure) {
      setError(failure);
      throw failure;
    } finally {
      setBusy(false);
    }
  }

  function openPanel(byPointer: boolean) {
    cancelClose();
    pointerClose.current = false;
    outsideClose.current = false;
    if (openRef.current) return;
    openRef.current = true;
    pointerOpen.current = byPointer;
    suppressFocusOpen.current = false;
    setOpen(true);
    void ensureFull().catch(() => undefined);
  }

  function closePanel() {
    cancelClose();
    // Escape and pointer-leave restore focus to the trigger; outside dismissal
    // prevents that restore entirely. Arm the one-shot flag only for the former.
    suppressFocusOpen.current = !outsideClose.current;
    openRef.current = false;
    pointerOpen.current = false;
    setOpen(false);
  }

  async function copy() {
    if (!full) return;
    setError(undefined);
    try {
      await copyText(full);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch (failure) {
      setError(failure);
    }
  }

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        if (next) openPanel(pointerOpen.current);
        else closePanel();
      }}
    >
      <Popover.Trigger asChild>
        <button
          type="button"
          className="url-trigger"
          aria-label={`查看 ${subscription.name} 的完整订阅 URL`}
          onBlur={() => {
            suppressFocusOpen.current = false;
          }}
          onClick={(event) => {
            // Focus opens the panel first; Radix's default click would toggle it closed.
            event.preventDefault();
            openPanel(false);
          }}
          onFocus={() => {
            if (suppressFocusOpen.current) {
              suppressFocusOpen.current = false;
              return;
            }
            if (pointerOpen.current) return;
            openPanel(false);
          }}
        >
          <code>{subscription.url}</code>
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          ref={contentRef}
          className="url-popover"
          side="bottom"
          align="start"
          sideOffset={6}
          aria-label={`${subscription.name} 的完整订阅 URL`}
          onPointerDownOutside={() => {
            outsideClose.current = true;
          }}
          onFocusOutside={() => {
            outsideClose.current = true;
          }}
          onPointerEnter={cancelClose}
          onPointerLeave={() => {
            if (pointerOpen.current) scheduleClose();
          }}
          onOpenAutoFocus={(event) => {
            if (pointerOpen.current) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            if (outsideClose.current) {
              event.preventDefault();
            }
            pointerClose.current = false;
            outsideClose.current = false;
          }}
        >
          <div className="url-popover-row">
            <input
              className="url-popover-input"
              readOnly
              aria-label="完整订阅 URL"
              value={full ?? ""}
              placeholder={busy ? "正在读取完整 URL…" : "无法读取完整 URL"}
              onDoubleClick={(event) => event.currentTarget.select()}
              spellCheck={false}
            />
            <Button
              variant="secondary"
              ghost
              aria-label={`复制 ${subscription.name} 的订阅 URL`}
              disabled={!full || busy}
              onClick={() => void copy()}
            >
              {copied ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <Copy size={14} aria-hidden="true" />
              )}
              <span className="visually-hidden" role="status">
                {copied ? "已复制" : error ? "复制失败" : ""}
              </span>
            </Button>
          </div>
          {error ? (
            <p className="field-error text-xs">{errorMessage(error) ?? "无法读取订阅 URL。"}</p>
          ) : null}
          <Popover.Arrow className="tooltip-arrow" />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function SubscriptionSection() {
  const { zone } = useBusinessTimezone();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [busy, setBusy] = useState<string>();
  const [feedback, setFeedback] = useState<{ tone: "success" | "error"; text: string }>();
  const subscriptions = useQuery({
    queryKey: queryKeys.proxySubscriptions,
    queryFn: ({ signal }) => proxySubscriptionsApi.list(signal),
  });
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: queryKeys.proxySubscriptions }),
      // 刷新会新增/更新出站代理，出站代理区与上游绑定一起刷新。
      client.invalidateQueries({ queryKey: queryKeys.egressProxies }),
      client.invalidateQueries({ queryKey: queryKeys.scheduledTasks }),
      client.invalidateQueries({ queryKey: queryKeys.scheduledTaskRunsAll }),
      client.invalidateQueries({ queryKey: queryKeys.upstreams }),
    ]);
  };
  async function mutate(id: string, action: "toggle" | "refresh", subscription: ProxySubscription) {
    if (busy) return;
    setBusy(id);
    setFeedback(undefined);
    try {
      if (action === "refresh") {
        const result = await proxySubscriptionsApi.refresh(id);
        const counts =
          result.run.summary && typeof result.run.summary === "object"
            ? (result.run.summary as Record<string, unknown>)
            : {};
        const added = counts.added ?? counts.Added ?? "—";
        const updated = counts.updated ?? counts.Updated ?? "—";
        const missing = counts.missing ?? counts.Missing ?? "—";
        setFeedback({
          tone: "success",
          text: `刷新完成：新增 ${added} · 更新 ${updated} · 缺失 ${missing}`,
        });
        await client.invalidateQueries({
          queryKey: queryKeys.scheduledTaskRuns(result.run.task_key),
        });
      } else {
        await proxySubscriptionsApi.update(id, {
          name: subscription.name,
          url: "",
          enabled: !subscription.enabled,
        });
      }
      await refresh();
    } catch (failure) {
      setFeedback({ tone: "error", text: errorMessage(failure) ?? "操作失败，请重试。" });
      await refresh();
    } finally {
      setBusy(undefined);
    }
  }

  const rows = subscriptions.data ?? [];
  return (
    <section
      id="subscriptions"
      className="surface-card anchor-card"
      aria-labelledby="subscriptions-heading"
    >
      <div className="panel-heading">
        <div>
          <h2 id="subscriptions-heading">订阅</h2>
          <p className="muted">
            订阅 URL 默认只显示域名脱敏值，行内可显式显示或复制；订阅更新由全局计划任务按 cron
            频率执行，计划停用时仍可手动刷新；执行记录在「计划任务」查看。
          </p>
        </div>
        <div className="panel-controls">
          <Button
            className="rounded-xl"
            onClick={() => void navigate("/system/proxy/subscriptions/new")}
          >
            新增订阅
          </Button>
        </div>
      </div>
      <div className="px-5 pb-5">
        {subscriptions.isPending ? (
          <Spinner label="正在加载代理订阅" />
        ) : subscriptions.isError ? (
          <ErrorState
            message={errorMessage(subscriptions.error) ?? "代理订阅加载失败"}
            onRetry={() => void subscriptions.refetch()}
          />
        ) : rows.length === 0 ? (
          <EmptyState
            compact
            title="暂无代理订阅"
            action={
              <Button
                variant="secondary"
                onClick={() => void navigate("/system/proxy/subscriptions/new")}
              >
                添加第一个订阅
              </Button>
            }
          >
            订阅由控制面按 cron 频率抓取，节点物化为出站代理并默认停用。
          </EmptyState>
        ) : (
          <section className="table-scroll table-scroll-card" aria-label="代理订阅">
            <table>
              <caption className="visually-hidden">代理订阅</caption>
              <thead>
                <tr>
                  <th scope="col">名称</th>
                  <th scope="col">脱敏 URL</th>
                  <th scope="col">更新频率</th>
                  <th scope="col">启停</th>
                  <th scope="col">最近 / 下次刷新</th>
                  <th scope="col">最近结果</th>
                  <th scope="col">节点数</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((subscription) => (
                  <Fragment key={subscription.id}>
                    <tr>
                      <td>
                        <strong>{subscription.name}</strong>
                        <p className="muted text-xs">
                          {subscription.enabled ? "计划刷新已启用" : "计划刷新已停用"}
                        </p>
                      </td>
                      <td>
                        <SubscriptionURL subscription={subscription} />
                      </td>
                      <td>{cronLabel(subscription.cron_expression, zone)}</td>
                      <td>
                        <Switch
                          checked={subscription.enabled}
                          label={`${subscription.enabled ? "停用" : "启用"} ${subscription.name}`}
                          disabled={Boolean(busy)}
                          onChange={() => void mutate(subscription.id, "toggle", subscription)}
                        />
                      </td>
                      <td className="text-xs">
                        <p>最近 {formatTime(subscription.last_refresh_at)}</p>
                        <p className="muted">
                          下次{" "}
                          {subscription.enabled
                            ? formatTime(subscription.next_run_at)
                            : "已停用（无计划）"}
                        </p>
                      </td>
                      <td className="max-w-56 break-words text-xs">
                        {subscription.last_error ? (
                          <span className="field-error">{subscription.last_error}</span>
                        ) : subscription.last_success_at ? (
                          <StatusBadge tone="success">成功</StatusBadge>
                        ) : (
                          <span className="muted">尚未刷新</span>
                        )}
                        {subscription.consecutive_failures > 0 && (
                          <p className="muted">{`连续失败 ${subscription.consecutive_failures} 次`}</p>
                        )}
                      </td>
                      <td className="tabular-nums">{subscription.node_count}</td>
                      <td>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            variant="secondary"
                            disabled={Boolean(busy)}
                            onClick={() => void mutate(subscription.id, "refresh", subscription)}
                          >
                            {busy === subscription.id ? "处理中…" : "立即刷新"}
                          </Button>
                          <Button
                            variant="secondary"
                            onClick={() =>
                              void navigate(
                                `/system/proxy/subscriptions/${encodeURIComponent(subscription.id)}/edit`,
                              )
                            }
                          >
                            编辑
                          </Button>
                          <DangerAction
                            label="退役"
                            title={`退役订阅 ${subscription.name}？`}
                            description="将退役订阅和它的全部节点；仍有节点被上游绑定时绑定保留，绑定上游 fail closed。名称、节点身份和凭据保留；Web 暂不提供恢复或永久删除，需要时通过 API/CLI 执行 Purge，退役不可恢复。"
                            action={async () => {
                              await proxySubscriptionsApi.remove(subscription.id);
                              await refresh();
                            }}
                          />
                        </div>
                      </td>
                    </tr>
                  </Fragment>
                ))}
              </tbody>
            </table>
          </section>
        )}
        {feedback && (
          <p
            role="status"
            className={feedback.tone === "error" ? "field-error mt-3" : "mt-3 text-sm"}
          >
            {feedback.text}
          </p>
        )}
      </div>
    </section>
  );
}
