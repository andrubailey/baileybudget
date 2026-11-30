"use client";

import { ViewTransition, useState } from "react";
import { usePathname } from "next/navigation";
import { MOBILE_ROUTES, isActiveTab } from "@/components/ui";

// Uses React's ViewTransition (the browser View Transitions API) instead of a
// CSS entrance animation. The old page fades out and the new one fades in the
// moment you click — a CSS animation on the new page could only start once
// its data had arrived, which read as a pause and then a jump.
//
// Desktop only (`enabled` is false for phones — decided on the server from
// the user agent, so the server and client render the same tree and nothing
// remounts after hydration). On a phone, every navigation snapshotting the
// whole screen made tab switches feel slow, and a quick second tap
// interrupted the running transition mid-fade and left the page flickering
// or blank. Phones get PhonePageEnter instead: only the incoming page
// animates, with a plain CSS animation, so there's no snapshot to wait for
// and a second tap just starts the next page's animation.
//
// Direction comes from the nav links' `transitionTypes` (see the dock in
// sidebar.tsx): "nav-forward" / "nav-back", resolving to the same fade.
// The key only changes on a real route change, so router.refresh() after a
// save doesn't animate the page.
export function PageTransition({
  children,
  enabled = true,
}: {
  children: React.ReactNode;
  enabled?: boolean;
}) {
  const pathname = usePathname();
  if (!enabled) return <PhonePageEnter pathname={pathname}>{children}</PhonePageEnter>;
  return (
    <ViewTransition
      key={pathname}
      enter={{ "nav-forward": "nav-forward", "nav-back": "nav-back", default: "page-fade" }}
      exit={{ "nav-forward": "nav-forward", "nav-back": "nav-back", default: "page-fade" }}
      default="none"
    >
      <div>{children}</div>
    </ViewTransition>
  );
}

type Direction = "forward" | "back" | "up";

function tabIndex(pathname: string) {
  return MOBILE_ROUTES.findIndex((route) => isActiveTab(route.href, pathname));
}

// Tab to tab: the new page slides in from the side of the tab you tapped
// (a tab to the right comes in from the right). Anything else (opening a
// page from inside one, or going back to a tab from it) rises in. The first
// render doesn't animate, so a cold start or reload just appears.
function PhonePageEnter({ pathname, children }: { pathname: string; children: React.ReactNode }) {
  const [shown, setShown] = useState<{ pathname: string; dir: Direction | null }>({ pathname, dir: null });
  let current = shown;
  if (shown.pathname !== pathname) {
    // Adjusting state while rendering (React's pattern for "derive from the
    // previous prop"), so the new page's first frame already has its direction.
    const from = tabIndex(shown.pathname);
    const to = tabIndex(pathname);
    const dir: Direction = from !== -1 && to !== -1 && from !== to ? (to > from ? "forward" : "back") : "up";
    current = { pathname, dir };
    setShown(current);
  }
  return (
    <div key={pathname} className="ui-page" data-dir={current.dir ?? undefined}>
      {children}
    </div>
  );
}
