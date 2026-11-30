"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { DESKTOP_ROUTES, MOBILE_ROUTES, isActiveTab, type MobileRouteKey } from "./routes";
import { useKeyboardInset } from "./use-keyboard-inset";
import { primeKeyboard } from "./prime-keyboard";

// Outline icons, filled in for the current tab (as iOS tab bars do). A cut-out
// inside a filled shape is drawn in the glass's own color.
const CUT = { stroke: "var(--glass-cutout)" };
const ICONS: Record<MobileRouteKey, (filled: boolean) => React.ReactNode> = {
  home: (filled) => (
    <path
      d="M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1v-8.5Z"
      fill={filled ? "currentColor" : "none"}
    />
  ),
  money: (filled) => (
    <>
      {filled && <path d="M12 3v9h9a9 9 0 0 0-9-9Z" fill="currentColor" />}
      <path d="M12 3v9h9" />
      <path d="M20.5 15.5A9 9 0 1 1 8.5 3.7" />
    </>
  ),
  accounts: (filled) => (
    <>
      <rect x="3" y="6" width="18" height="13" rx="2" fill={filled ? "currentColor" : "none"} />
      <path d="M3 10h18M7 15h3" style={filled ? CUT : undefined} />
    </>
  ),
  activity: (filled) => <path d="M3 12h4l3-7 4 14 3-7h4" strokeWidth={filled ? 2.6 : undefined} />,
};

// Fixed mobile nav, in iOS 26's liquid glass: the destinations in one glass
// pill (icon and label on phones, icon only on desktop) with a lighter glass
// lens under the current one that slides to whichever you tap, an optional
// bell at the end of that pill that opens notifications, and a separate
// glass pill on the right for the primary "+" action. That pill has a second slot, `secondaryAction`,
// reserved for a future voice-entry button — it renders nothing until one
// is passed. Hidden while the on-screen keyboard is open. Each surface shows
// only at its own width, so the phone and desktop can use different pages.
export function BottomNav({
  surface = "phone",
  routes = MOBILE_ROUTES,
  onAdd,
  addDisabled = false,
  addLabel = "Add transaction",
  addKeyboard,
  notifications,
  extras,
  secondaryAction,
}: {
  surface?: "phone" | "desktop";
  routes?: typeof MOBILE_ROUTES | typeof DESKTOP_ROUTES;
  onAdd: () => void;
  addDisabled?: boolean;
  addLabel?: string;
  // Raise this keyboard during the "+" tap (see primeKeyboard), for an add
  // flow that opens straight into a field.
  addKeyboard?: "decimal" | "numeric" | "text";
  // Adds the bell; `count` shows as a badge when above zero.
  notifications?: { count: number; onPress: () => void };
  // More cells at the end of the tabs pill; use the ui-bottom-nav-tab class.
  extras?: React.ReactNode;
  // Future voice entry. Pass a <button className="ui-bottom-nav-action ui-pressable"> to fill it.
  secondaryAction?: React.ReactNode;
}) {
  const pathname = usePathname();
  // The tab just tapped, so the highlight moves with the finger instead of
  // waiting for the navigation to commit.
  const [tapped, setTapped] = useState<{ href: string; from: string } | null>(null);
  const keyboardOpen = useKeyboardInset() > 0;
  const activeIndex = routes.findIndex((route) => isActiveTab(route.href, pathname));
  const tappedIndex = tapped?.from === pathname ? routes.findIndex((r) => r.href === tapped.href) : -1;
  const lensIndex = tappedIndex !== -1 ? tappedIndex : activeIndex;

  // The lens's slide is a CSS transition on `translate`; this adds the
  // "liquid" part on top, stretching it wide and a little flat mid-move and
  // letting it settle back, the way iOS's glass does.
  const lensRef = useRef<HTMLSpanElement>(null);
  const lastLensIndex = useRef(lensIndex);
  useEffect(() => {
    const from = lastLensIndex.current;
    lastLensIndex.current = lensIndex;
    const lens = lensRef.current;
    if (!lens || from === -1 || lensIndex === -1 || from === lensIndex) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const stretch = 1 + Math.min(0.5, 0.18 * Math.abs(lensIndex - from));
    lens.animate(
      [{ scale: "1 1" }, { scale: `${stretch} 0.9`, offset: 0.35 }, { scale: "1 1" }],
      { duration: 480, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
  }, [lensIndex]);

  // iOS Safari only applies :active (the press feedback) when the page has
  // a touch listener; an empty passive one is enough.
  useEffect(() => {
    const noop = () => {};
    document.addEventListener("touchstart", noop, { passive: true });
    return () => document.removeEventListener("touchstart", noop);
  }, []);

  return (
    <nav
      aria-label="Main"
      className="ui-bottom-nav"
      data-surface={surface}
      data-hidden={keyboardOpen ? "true" : undefined}
    >
      <div
        className="ui-bottom-nav-tabs"
        style={{ "--count": routes.length, "--index": Math.max(0, lensIndex) } as React.CSSProperties}
      >
        <span
          ref={lensRef}
          aria-hidden="true"
          className="ui-bottom-nav-lens"
          data-hidden={lensIndex === -1 ? "true" : undefined}
        />
        {routes.map((route, i) => {
          const active = i === activeIndex;
          const highlighted = i === lensIndex;
          return (
            <Link
              key={route.key}
              href={route.href}
              aria-label={route.label}
              title={route.label}
              aria-current={active ? "page" : undefined}
              data-active={highlighted ? "true" : undefined}
              // Loads the whole tab ahead of time, so the first tap on it is
              // as instant as the rest. Cached for staleTimes in next.config.
              prefetch={true}
              onClick={() => setTapped({ href: route.href, from: pathname })}
              transitionTypes={
                activeIndex === -1 || active ? undefined : [i > activeIndex ? "nav-forward" : "nav-back"]
              }
              className="ui-bottom-nav-tab ui-pressable"
            >
              <svg
                width="24"
                height="24"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                {ICONS[route.key](highlighted)}
              </svg>
              <span className="ui-bottom-nav-label" aria-hidden="true">
                {route.label}
              </span>
            </Link>
          );
        })}
        {notifications && (
          <button
            type="button"
            onClick={notifications.onPress}
            aria-haspopup="dialog"
            title="Notifications"
            aria-label={notifications.count > 0 ? `Notifications, ${notifications.count} active` : "Notifications"}
            className="ui-bottom-nav-tab ui-pressable relative"
          >
            <svg
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M6 9a6 6 0 1 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9ZM10 20.5a2.2 2.2 0 0 0 4 0" />
            </svg>
            {notifications.count > 0 && (
              <span aria-hidden="true" className="ui-bottom-nav-badge">
                {notifications.count > 9 ? "9+" : notifications.count}
              </span>
            )}
          </button>
        )}
        {extras}
      </div>
      <div className="ui-bottom-nav-actions">
        {secondaryAction}
        <button
          type="button"
          onClick={() => {
            if (addKeyboard) primeKeyboard(addKeyboard);
            onAdd();
          }}
          disabled={addDisabled}
          aria-label={addLabel}
          className="ui-bottom-nav-action ui-pressable"
        >
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth={2.25} strokeLinecap="round" />
          </svg>
        </button>
      </div>
    </nav>
  );
}
