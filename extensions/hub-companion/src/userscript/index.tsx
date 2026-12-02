import { createRoot } from "react-dom/client";
import { createRuntime } from "./app";
import { installHubCreateKeyHijack } from "./hub-hijack";
import { addPanelHost } from "./runtime";
import { PANEL_CSS } from "./ui/styles";
import { Panel } from "./ui/panel";

function fatal(message: string): void {
  const notice = document.createElement("div");
  notice.textContent = `HUB Companion 启动失败：${message}`;
  notice.setAttribute("role", "alert");
  Object.assign(notice.style, {
    position: "fixed",
    right: "16px",
    bottom: "16px",
    zIndex: "2147483001",
    maxWidth: "420px",
    padding: "12px",
    borderRadius: "10px",
    border: "1px solid #b42318",
    background: "#fef3f2",
    color: "#7a1a12",
    font: "13px/1.5 sans-serif",
  });
  document.body.appendChild(notice);
}

function bootstrap(): void {
  try {
    const pageWindow = (typeof unsafeWindow !== "undefined" ? unsafeWindow : window) as Window;
    const runtime = createRuntime(pageWindow);
    installHubCreateKeyHijack(runtime);
    const host = addPanelHost();
    if (host.dataset.tnMounted === "1") return;
    host.dataset.tnMounted = "1";
    // Closed shadow root keeps the System API Key input and HUB LLM Key flow out of page scripts.
    let shadow: ShadowRoot;
    try {
      shadow = host.attachShadow({ mode: "closed" });
    } catch {
      throw new Error("页面已存在旧版 HUB Companion 面板，请刷新页面后重试。");
    }
    try {
      const style = document.createElement("style");
      style.textContent = PANEL_CSS;
      shadow.appendChild(style);
    } catch {
      // CSP may block inline styles; the panel stays usable, just unstyled.
    }
    const container = document.createElement("div");
    container.className = "tnx-root";
    shadow.appendChild(container);
    createRoot(container).render(<Panel runtime={runtime} />);
  } catch (error) {
    fatal(error instanceof Error ? error.message : String(error));
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", bootstrap, { once: true });
} else {
  bootstrap();
}
