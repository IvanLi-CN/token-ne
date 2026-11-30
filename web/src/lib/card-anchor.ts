import { useEffect } from "react";
import { useLocation } from "react-router";

/**
 * Scroll the card targeted by the location hash into view, then pulse it once.
 *
 * Shared by the long system pages (Cores and System → 模型) so every anchor lands
 * below the fixed header and receives the same focus feedback.
 */
export function useCardAnchorScroll(ready: boolean) {
  const location = useLocation();
  useEffect(() => {
    if (!ready || !location.hash) return;
    const card = document.getElementById(location.hash.slice(1))?.closest(".anchor-card");
    if (!(card instanceof HTMLElement)) return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const scrollToCard = (fallback = false) =>
      card.scrollIntoView({ block: "start", behavior: fallback || reduced ? "instant" : "smooth" });
    scrollToCard();
    const animation = new AbortController();
    let cleanupTimer = 0;
    let pulseFallback = 0;
    if (!reduced) {
      // Glow once the card has come to rest, not while it is still travelling.
      let pulsed = false;
      const startPulse = () => {
        if (pulsed) return;
        pulsed = true;
        card.classList.remove("anchor-card-focus");
        void card.offsetWidth;
        card.classList.add("anchor-card-focus");
        window.clearTimeout(pulseFallback);
        card.addEventListener("animationend", () => card.classList.remove("anchor-card-focus"), {
          once: true,
          signal: animation.signal,
        });
        // Belt and braces: some environments never dispatch animationend.
        cleanupTimer = window.setTimeout(() => card.classList.remove("anchor-card-focus"), 3400);
      };
      const began = performance.now();
      let restingScroll = window.scrollY;
      let steadyFrames = 0;
      const watchRest = () => {
        if (animation.signal.aborted) return;
        steadyFrames = window.scrollY === restingScroll ? steadyFrames + 1 : 0;
        restingScroll = window.scrollY;
        if (steadyFrames >= 3 && performance.now() - began > 250) startPulse();
        else requestAnimationFrame(watchRest);
      };
      requestAnimationFrame(watchRest);
      window.addEventListener("scrollend", startPulse, { once: true, signal: animation.signal });
      pulseFallback = window.setTimeout(startPulse, 1500);
    }
    // The mobile drawer releases its scroll lock slightly after the navigation
    // commits, so retry once the lock is gone instead of losing the first call.
    // The last retry skips animation: some environments suppress smooth scrolls,
    // and the card must still land in view.
    const startScroll = window.scrollY;
    const retries = [120, 400].map((delay) =>
      window.setTimeout(() => {
        if (window.scrollY === startScroll) scrollToCard(delay >= 400);
      }, delay),
    );
    return () => {
      animation.abort();
      window.clearTimeout(cleanupTimer);
      window.clearTimeout(pulseFallback);
      card.classList.remove("anchor-card-focus");
      for (const timer of retries) window.clearTimeout(timer);
    };
  }, [ready, location]);
}
