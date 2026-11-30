// The three mobile destinations, in bottom-nav order: are we on budget and
// on track for our goals (Home, which also holds the month's categories),
// are the balances right (Accounts), and what left each account (Activity).
// The old Money tab's page (/budget) still exists for links into it.
export const MOBILE_ROUTES = [
  { key: "home", href: "/", label: "Home" },
  { key: "accounts", href: "/balances", label: "Accounts" },
  { key: "activity", href: "/recent", label: "Activity" },
] as const;

// The same four tabs on desktop, opening the full desktop pages.
export const DESKTOP_ROUTES = [
  { key: "home", href: "/", label: "Home" },
  { key: "money", href: "/spending", label: "Money" },
  { key: "accounts", href: "/accounts", label: "Accounts" },
  { key: "activity", href: "/transactions", label: "Activity" },
] as const;

// Every key either nav uses, so one icon set covers both.
export type MobileRouteKey = (typeof MOBILE_ROUTES | typeof DESKTOP_ROUTES)[number]["key"];

// "/" would otherwise match every path via startsWith.
export function isActiveTab(href: string, pathname: string) {
  return href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);
}
