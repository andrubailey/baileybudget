"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { DESKTOP_ROUTES, MOBILE_ROUTES, isActiveTab, type MobileRouteKey } from "./routes";
import { useKeyboardInset } from "./use-keyboard-inset";
import { primeKeyboard } from "./prime-keyboard";

const ICONS: Record<MobileRouteKey, React.ReactNode> = {
  home: <path d="M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1v-8.5Z" />,
  money: (
    <>
      <path d="M12 3v9h9" />
      <path d="M20.5 15.5A9 9 0 1 1 8.5 3.7" />
    </>
  ),
  accounts: (
    <>
      <rect x="3" y="6" width="18" height="13" rx="2" />
      <path d="M3 10h18M7 15h3" />
    </>
  ),
  activity: <path d="M3 12h4l3-7 4 14 3-7h4" />,
};

// Fixed mobile nav: the four destinations as icons in one glass pill (the
// active one lit in a lighter pill), an optional bell at the end of that
// pill that opens notifications, and a separate glass pill on the right for
// the primary "+" action. That pill has a second slot, `secondaryAction`,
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
      <div className="ui-bottom-nav-tabs">
        {routes.map((route, i) => {
          const active = i === activeIndex;
          const highlighted = tapped?.from === pathname ? tapped.href === route.href : active;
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
                {ICONS[route.key]}
              </svg>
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
