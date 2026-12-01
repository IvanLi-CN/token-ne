import { createContext, type ReactNode, useContext, useEffect, useState } from "react";

export type ThemeMode = "light" | "dark" | "system";
type ResolvedTheme = "light" | "dark";
const STORAGE_KEY = "token-ne.theme";
const darkQuery = "(prefers-color-scheme: dark)";
const ThemeContext = createContext<{
  mode: ThemeMode;
  theme: ResolvedTheme;
  setMode: (mode: ThemeMode) => void;
} | null>(null);

function storedMode(): ThemeMode | null {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "light" || saved === "dark" || saved === "system") return saved;
  } catch {
    /* Storage may be unavailable. */
  }
  return null;
}
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setStoredMode] = useState<ThemeMode>(() => storedMode() ?? "system");
  const [systemDark, setSystemDark] = useState(
    () => typeof window.matchMedia === "function" && window.matchMedia(darkQuery).matches,
  );
  const theme: ResolvedTheme = mode === "system" ? (systemDark ? "dark" : "light") : mode;
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(darkQuery);
    const sync = () => setSystemDark(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  useEffect(() => {
    const root = document.documentElement;
    if (root.dataset.theme === theme) return;
    const reduced =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!reduced) {
      // Cleanup removed the class in this same flush; make the style system
      // observe that removal so the next blur starts a fresh animation.
      void root.offsetWidth;
    }
    root.dataset.theme = theme;
    if (reduced) return;
    // Every surface token interpolates (see index.css @property). Descendants
    // lose their own colour transitions for the same window so no card can
    // finish before another.
    root.classList.add("theme-switching");
    const seconds = Number.parseFloat(getComputedStyle(root).transitionDuration);
    const timer = window.setTimeout(
      () => root.classList.remove("theme-switching"),
      (Number.isFinite(seconds) ? seconds * 1000 : 520) + 60,
    );
    return () => {
      window.clearTimeout(timer);
      root.classList.remove("theme-switching");
    };
  }, [theme]);
  function setMode(next: ThemeMode) {
    setStoredMode(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* Theme remains usable without persistence. */
    }
  }
  return <ThemeContext.Provider value={{ mode, theme, setMode }}>{children}</ThemeContext.Provider>;
}
export function useTheme() {
  const context = useContext(ThemeContext);
  if (!context) throw new Error("ThemeProvider is missing");
  return context;
}
