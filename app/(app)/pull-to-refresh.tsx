"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter, usePathname } from "next/navigation";

const PULL_THRESHOLD = 64;
const MAX_PULL = 96;

// Installed as a PWA (see manifest.json / appleWebApp in layout.tsx), a
// home-screen launch runs standalone with no browser chrome — which means
// no native pull-to-refresh either, unlike a normal mobile browser tab.
// This reimplements the gesture: pulling down while already scrolled to the
// very top re-fetches the current page's server data. The drag writes a
// transform straight to the DOM, so following the finger never re-renders or
// re-lays out the page; state only changes when the label does.
export function PullToRefresh({ children }: { children: React.ReactNode }) {
  const [armed, setArmed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const startY = useRef<number | null>(null);
  const pull = useRef(0);
  const router = useRouter();
  const pathname = usePathname();

  function move(distance: number, animate: boolean) {
    pull.current = distance;
    const content = contentRef.current;
    if (!content) return;
    content.style.transition = animate ? "transform var(--duration-base) var(--ease-out)" : "none";
    // No transform at rest: it would turn this into the containing block for
    // every position: fixed element on the page.
    content.style.transform = distance > 0 ? `translateY(${distance}px)` : "";
  }

  // This component lives in the persistent layout, so it never unmounts
  // between page navigations — a touch gesture interrupted mid-drag by a
  // client-side route change (rather than ending with a normal touchend)
  // would otherwise leave the page pulled down on every page after.
  useEffect(() => {
    startY.current = null;
    move(0, false);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- syncing drag state with the router, an external system, after a navigation
    setArmed(false);
  }, [pathname]);

  function resetGesture() {
    startY.current = null;
    setArmed(false);
    move(0, true);
  }

  function handleTouchStart(e: React.TouchEvent) {
    startY.current = window.scrollY > 0 || refreshing ? null : e.touches[0].clientY;
  }

  function handleTouchMove(e: React.TouchEvent) {
    if (startY.current === null) return;
    const delta = e.touches[0].clientY - startY.current;
    const distance = delta > 0 ? Math.min(MAX_PULL, delta * 0.5) : 0;
    move(distance, false);
    setArmed(distance >= PULL_THRESHOLD);
  }

  function handleTouchEnd() {
    startY.current = null;
    setArmed(false);
    if (pull.current < PULL_THRESHOLD) {
      move(0, true);
      return;
    }
    setRefreshing(true);
    move(PULL_THRESHOLD, true);
    router.refresh();
    // router.refresh() doesn't expose a "done" promise, so this is an
    // approximation of typical fetch time rather than a precise signal.
    setTimeout(() => {
      setRefreshing(false);
      move(0, true);
    }, 700);
  }

  return (
    <div
      className="relative"
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      // Fires when the browser cancels a touch sequence outright (e.g. an
      // in-progress gesture interrupted by a navigation, an OS gesture, or a
      // scroll taking over) — without this, that case never reaches
      // handleTouchEnd and the page would stay pulled down.
      onTouchCancel={resetGesture}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 flex justify-center pt-(--space-2) text-xs text-text-faint lg:hidden"
      >
        <span className={refreshing ? "animate-spin" : ""}>
          {refreshing ? "↻" : armed ? "Release to refresh" : "↓"}
        </span>
      </div>
      <div ref={contentRef} className="relative bg-bg">
        {children}
      </div>
    </div>
  );
}
