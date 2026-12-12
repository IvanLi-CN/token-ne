/** Scoped styles for the Shadow DOM panel; no page CSS or remote assets. */
export const PANEL_CSS = `
:host { all: initial; }
:host, :host * { box-sizing: border-box; }
.tnx-root {
  --bg: #ffffff;
  --bg-muted: #f4f5f7;
  --text: #16181d;
  --muted: #5b6472;
  --border: #d8dce3;
  --accent: #2f6feb;
  --accent-text: #ffffff;
  --danger: #b42318;
  --danger-bg: #fef3f2;
  --warn: #8a5300;
  --warn-bg: #fff8e6;
  --ok: #17663a;
  --ok-bg: #ecfdf3;
  --focus: #2f6feb;
  color: var(--text);
  font: 13px/1.5 ui-sans-serif, -apple-system, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", sans-serif;
}
@media (prefers-color-scheme: dark) {
  .tnx-root {
    --bg: #16181d;
    --bg-muted: #1f232b;
    --text: #e8eaed;
    --muted: #9aa3af;
    --border: #343a45;
    --accent: #6b9bff;
    --accent-text: #0b1020;
    --danger: #ff8f86;
    --danger-bg: #2a1715;
    --warn: #ffc56b;
    --warn-bg: #2a2113;
    --ok: #7ce0a8;
    --ok-bg: #12251a;
    --focus: #9db9ff;
  }
}
.tnx-launcher {
  position: fixed; right: 20px; bottom: 20px; z-index: 2147483000;
  padding: 10px 16px; border-radius: 999px; border: 1px solid var(--border, #d8dce3);
  background: var(--bg, #fff); color: var(--text, #16181d);
  box-shadow: 0 8px 24px rgba(0, 0, 0, .18);
  font: 600 13px/1.2 ui-sans-serif, -apple-system, "Segoe UI", "PingFang SC", sans-serif;
  cursor: grab; touch-action: none; user-select: none;
}
.tnx-launcher:hover { border-color: var(--accent, #2f6feb); }
.tnx-launcher:active, .tnx-launcher[data-dragging="true"] { cursor: grabbing; }
.tnx-launcher[data-dragging="true"] { opacity: .88; box-shadow: 0 12px 32px rgba(0, 0, 0, .26); }
.tnx-panel {
  position: fixed; right: 16px; bottom: 16px; z-index: 2147483001;
  width: min(560px, calc(100vw - 32px)); height: min(760px, calc(100vh - 32px));
  display: flex; flex-direction: column; overflow: hidden;
  background: var(--bg); color: var(--text);
  border: 1px solid var(--border); border-radius: 14px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, .28);
}
.tnx-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 12px 14px; border-bottom: 1px solid var(--border); }
.tnx-title { display: flex; align-items: baseline; gap: 8px; font-weight: 700; }
.tnx-version { color: var(--muted); font-weight: 400; font-size: 12px; }
.tnx-icon { width: 28px; height: 28px; border-radius: 8px; border: 1px solid var(--border); background: transparent; color: inherit; cursor: pointer; font-size: 16px; line-height: 1; }
.tnx-tabs { display: flex; gap: 4px; padding: 8px 10px 0; border-bottom: 1px solid var(--border); flex-wrap: wrap; }
.tnx-tab { border: 0; background: transparent; color: var(--muted); padding: 8px 10px; border-radius: 8px 8px 0 0; cursor: pointer; font: inherit; }
.tnx-tab[aria-selected="true"] { color: var(--text); background: var(--bg-muted); box-shadow: inset 0 -2px 0 var(--accent); }
.tnx-panel-banner { margin: 10px 14px 0; }
.tnx-body { padding: 12px 14px 16px; overflow: auto; display: flex; flex-direction: column; gap: 12px; }
.tnx-section { display: flex; flex-direction: column; gap: 10px; }
.tnx-card { border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; background: var(--bg); display: flex; flex-direction: column; gap: 6px; }
.tnx-card--muted { background: var(--bg-muted); }
.tnx-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.tnx-title-sm { font-weight: 650; }
.tnx-meta { color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
.tnx-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; overflow-wrap: anywhere; }
.tnx-field { display: flex; flex-direction: column; gap: 4px; }
.tnx-label { font-weight: 600; font-size: 12px; }
.tnx-input, .tnx-select, .tnx-textarea {
  width: 100%; padding: 7px 9px; border-radius: 8px; border: 1px solid var(--border);
  background: var(--bg); color: var(--text); font: inherit;
}
.tnx-textarea { min-height: 60px; resize: vertical; }
.tnx-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.tnx-button { border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--text); padding: 7px 11px; font: inherit; cursor: pointer; white-space: nowrap; }
.tnx-button:hover:not(:disabled) { border-color: var(--accent); }
.tnx-button:disabled { opacity: .55; cursor: not-allowed; }
.tnx-button--primary { background: var(--accent); border-color: var(--accent); color: var(--accent-text); font-weight: 600; }
.tnx-button--danger { color: var(--danger); border-color: var(--danger); }
.tnx-button--ghost { border-color: transparent; color: var(--muted); }
.tnx-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.tnx-badge { display: inline-block; padding: 1px 7px; border-radius: 999px; border: 1px solid var(--border); color: var(--muted); font-size: 11px; }
.tnx-notice { padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg-muted); }
.tnx-error { color: var(--danger); background: var(--danger-bg); border-color: var(--danger); }
.tnx-warning { color: var(--warn); background: var(--warn-bg); border-color: var(--warn); }
.tnx-success { color: var(--ok); background: var(--ok-bg); border-color: var(--ok); }
.tnx-empty { color: var(--muted); padding: 12px; text-align: center; border: 1px dashed var(--border); border-radius: 10px; }
.tnx-progress { display: flex; gap: 6px; flex-wrap: wrap; }
.tnx-step { padding: 3px 8px; border-radius: 999px; border: 1px solid var(--border); color: var(--muted); font-size: 11px; }
.tnx-step[data-state="done"] { color: var(--ok); border-color: var(--ok); }
.tnx-step[data-state="current"] { color: var(--text); border-color: var(--accent); font-weight: 600; }
.tnx-check { display: flex; align-items: center; gap: 6px; }
.tnx-check input { width: 16px; height: 16px; }
.tnx-model-row { display: grid; grid-template-columns: 20px minmax(0, 1fr) minmax(0, 1fr); gap: 8px; align-items: center; padding: 6px 0; border-bottom: 1px dashed var(--border); }
.tnx-model-row:last-child { border-bottom: 0; }
.tnx-filters { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.tnx-scroll { max-height: 300px; overflow: auto; border: 1px solid var(--border); border-radius: 8px; padding: 6px 10px; }
.tnx-steps-list { margin: 0; padding-left: 18px; color: var(--muted); }
.tnx-link { color: var(--accent); text-decoration: underline; }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
@media (prefers-reduced-motion: no-preference) {
  .tnx-panel, .tnx-button { transition: border-color .15s ease, background-color .15s ease; }
}
@media (prefers-reduced-motion: reduce) {
  .tnx-panel, .tnx-button { transition: none; }
}
@media (max-width: 520px) {
  .tnx-panel { right: 0; bottom: 0; width: 100vw; height: 100vh; border-radius: 0; }
  .tnx-grid, .tnx-filters { grid-template-columns: 1fr; }
}
`;
