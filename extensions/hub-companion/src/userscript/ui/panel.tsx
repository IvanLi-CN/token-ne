import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import type { CompanionRuntime, PanelTab } from "../app";
import { SCRIPT_VERSION } from "../meta";
import { useFlow, useHijack, useHubStatus } from "./common";
import { FlowView } from "./flow-view";
import { KeysView } from "./keys-view";
import { MarketView } from "./market-view";
import { SettingsView } from "./settings-view";
import { useLauncherDrag } from "./use-launcher-drag";

type Tab = PanelTab;

const TAB_LABEL: Record<Tab, string> = {
  market: "市场",
  keys: "Managed Keys",
  flow: "创建流程",
  settings: "Settings",
};

export function Panel({ runtime }: { runtime: CompanionRuntime }) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<Tab>("market");
  const flow = useFlow(runtime);
  const status = useHubStatus(runtime);
  const hijack = useHijack(runtime);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const launcherRef = useRef<HTMLButtonElement | null>(null);
  const launcher = useLauncherDrag(runtime.settings.kv);
  const hadFlow = useRef(flow !== null);
  const wasOpen = useRef(false);
  const seenHijack = useRef(0);

  useEffect(() => {
    if (!hijack.open || hijack.seq === seenHijack.current) return;
    seenHijack.current = hijack.seq;
    setOpen(true);
    setTab(hijack.tab);
  }, [hijack]);

  useEffect(() => {
    if (open) closeRef.current?.focus();
    else if (wasOpen.current) launcherRef.current?.focus();
    wasOpen.current = open;
  }, [open]);

  useEffect(() => {
    const hasFlow = flow !== null;
    if (hasFlow && !hadFlow.current) {
      setTab("flow");
      setTimeout(() => navRef.current?.querySelector<HTMLButtonElement>("#tnx-tab-flow")?.focus(), 0);
    }
    if (!hasFlow && hadFlow.current) {
      const next = tab === "flow" ? "market" : tab;
      setTab(next);
      if (next !== tab) {
        setTimeout(() => navRef.current?.querySelector<HTMLButtonElement>(`#tnx-tab-${next}`)?.focus(), 0);
      }
    }
    hadFlow.current = hasFlow;
  }, [flow !== null, tab]);

  const tabs: Tab[] = flow
    ? ["market", "keys", "flow", "settings"]
    : ["market", "keys", "settings"];

  const moveTabFocus = (event: KeyboardEvent<HTMLElement>) => {
    const keys = ["ArrowRight", "ArrowLeft", "Home", "End"];
    if (!keys.includes(event.key) || !navRef.current) return;
    const buttons = Array.from(
      navRef.current.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    if (buttons.length === 0) return;
    event.preventDefault();
    const current = buttons.findIndex((button) => button.id === `tnx-tab-${tab}`);
    let next = current;
    if (event.key === "ArrowRight") next = (current + 1) % buttons.length;
    if (event.key === "ArrowLeft") next = (current - 1 + buttons.length) % buttons.length;
    if (event.key === "Home") next = 0;
    if (event.key === "End") next = buttons.length - 1;
    const target = buttons[next];
    if (!target) return;
    target.focus();
    setTab(tabs[next] ?? "market");
  };

  if (!open) {
    const { position, dragging: isDragging, wasDragged } = launcher;
    return (
      <button
        ref={launcherRef}
        className="tnx-launcher"
        type="button"
        aria-expanded={false}
        aria-haspopup="dialog"
        data-dragging={isDragging ? "true" : undefined}
        title="拖动可移动位置；拖动后的位置会被记住"
        style={position ? { right: `${position.right}px`, bottom: `${position.bottom}px` } : undefined}
        onPointerDown={launcher.onPointerDown}
        onPointerMove={launcher.onPointerMove}
        onPointerUp={launcher.onPointerUp}
        onPointerCancel={launcher.onPointerCancel}
        onKeyDown={(event) => {
          // Keyboard has no drag, so provide an explicit way back to the default corner.
          if (event.key === "Home" && event.altKey) launcher.reset();
        }}
        onClick={() => {
          // A drag ends on the launcher; it must not also open the panel.
          if (wasDragged()) return;
          setOpen(true);
        }}
      >
        HUB Companion
      </button>
    );
  }

  return (
    <section
      className="tnx-panel"
      role="dialog"
      aria-modal="false"
      aria-label="HUB Companion"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          setOpen(false);
        }
      }}
    >
      <header className="tnx-header">
        <div className="tnx-title">
          <span>HUB Companion</span>
          <span className="tnx-version">v{SCRIPT_VERSION}</span>
        </div>
        <button
          ref={closeRef}
          className="tnx-icon"
          type="button"
          aria-label="关闭 HUB Companion"
          onClick={() => setOpen(false)}
        >
          ×
        </button>
      </header>

      <nav
        ref={navRef}
        className="tnx-tabs"
        role="tablist"
        aria-label="HUB Companion 视图"
        onKeyDown={moveTabFocus}
      >
        {tabs.map((entry) => (
          <button
            key={entry}
            id={`tnx-tab-${entry}`}
            className="tnx-tab"
            type="button"
            role="tab"
            aria-selected={tab === entry}
            aria-controls={tab === entry ? `tnx-panel-${tab}` : undefined}
            onClick={() => setTab(entry)}
          >
            {TAB_LABEL[entry]}
          </button>
        ))}
      </nav>

      {status.compatibility.reason ? (
        <div className="tnx-notice tnx-warning tnx-panel-banner" role="status">
          {status.compatibility.reason}
        </div>
      ) : null}

      {hijack.message ? (
        <div className="tnx-notice tnx-error tnx-panel-banner" role="alert">
          <div>{hijack.message}</div>
          {hijack.recovery ? <div className="tnx-meta">{hijack.recovery}</div> : null}
          <div className="tnx-actions">
            <button
              className="tnx-button"
              type="button"
              onClick={() => runtime.hijack.clearNotice()}
            >
              关闭提示
            </button>
          </div>
        </div>
      ) : null}

      <div
        className="tnx-body"
        id={`tnx-panel-${tab}`}
        role="tabpanel"
        aria-labelledby={`tnx-tab-${tab}`}
      >
        {tab === "market" ? (
          <MarketView runtime={runtime} onFlowStarted={() => setTab("flow")} />
        ) : null}
        {tab === "keys" ? (
          <KeysView runtime={runtime} onFlowStarted={() => setTab("flow")} />
        ) : null}
        {tab === "flow" ? <FlowView runtime={runtime} /> : null}
        {tab === "settings" ? <SettingsView runtime={runtime} /> : null}
      </div>
    </section>
  );
}
