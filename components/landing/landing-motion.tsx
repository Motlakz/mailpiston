"use client";

import { useEffect, useRef } from "react";

const FIRST_MOVE = ["scroll", "pointermove", "touchstart", "keydown"] as const;

/**
 * The hero settles in with CSS, so it is painted before any script runs. The
 * scroll library is only fetched once somebody actually moves.
 */
export function LandingMotion({ children }: { children: React.ReactNode }) {
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const scope = root.current;
    if (!scope || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    let stop: (() => void) | undefined;
    let cancelled = false;

    const forget = () => FIRST_MOVE.forEach((name) => window.removeEventListener(name, start));
    function start() {
      forget();
      void import("./scroll-motion").then(({ startScrollMotion }) => {
        if (!cancelled && scope) stop = startScrollMotion(scope);
      });
    }

    if (window.scrollY > 0) start();
    else FIRST_MOVE.forEach((name) => window.addEventListener(name, start, { passive: true }));

    return () => {
      cancelled = true;
      forget();
      stop?.();
    };
  }, []);

  useEffect(() => {
    const scope = root.current;
    if (!scope) return;

    const onPointerMove = (event: PointerEvent) => {
      const target = (event.target as HTMLElement).closest<HTMLElement>(".spotlight-card");
      if (!target) return;
      const bounds = target.getBoundingClientRect();
      target.style.setProperty("--spot-x", `${event.clientX - bounds.left}px`);
      target.style.setProperty("--spot-y", `${event.clientY - bounds.top}px`);
    };

    scope.addEventListener("pointermove", onPointerMove);
    return () => {
      scope.removeEventListener("pointermove", onPointerMove);
    };
  }, []);

  return <div className="site-shell landing-v2" ref={root}>{children}</div>;
}
