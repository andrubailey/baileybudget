import { Sidebar } from "./sidebar";
import { MobileBottomNav } from "./mobile-bottom-nav";
import { Screen } from "@/components/ui";
import { ToastProvider } from "./toast";
import { GlobalShortcuts } from "./global-shortcuts";
import { ShortcutsModal } from "./shortcuts-modal";
import { PullToRefresh } from "./pull-to-refresh";
import { PageTransition } from "./page-transition";
import { FinancesChat } from "./lazy-finances-chat";
import { NotificationsProvider, type NotificationIssue } from "./notifications";
import { FreshnessWatcher } from "./freshness-watcher";
import { BudgetAutoLock } from "./budget-auto-lock";
import { getWeeklyRecapData } from "./weekly-recap";
import { getTable } from "@/lib/snapshot";
import { activitySignature } from "@/lib/activity-signature";
import { getCurrentSession, getCurrentUserProfile } from "@/lib/profile";
import { getAccounts, getBillsDueSoonCount, getCategories, getLowBalanceAccountCount } from "@/lib/queries";
import { getPeriods, pickPeriod } from "@/lib/periods";
import { headers } from "next/headers";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  // getCurrentSession() reads the JWT straight from cookies with no network
  // call — the real validation already happened in proxy.ts's middleware.
  // The nav badge count and the notifications below both come from the
  // cached transactions snapshot, so this layout costs no database round
  // trip at all. The recap is one of those notifications, so it's fetched
  // here too — it needs to be reachable app-wide, not just on the Overview.
  // periods/accounts/categories feed the mobile tab bar's Add sheet, which
  // opens in place as a modal — all read from the same cached snapshot.
  const [session, transactions, splits, recap, billsDueSoon, lowBalanceCount, periods, accounts, categories] =
    await Promise.all([
      getCurrentSession(),
      getTable("transactions"),
      getTable("transaction_splits"),
      getWeeklyRecapData(),
      getBillsDueSoonCount(),
      getLowBalanceAccountCount(),
      getPeriods(),
      getAccounts(),
      getCategories(),
    ]);
  const addPeriod = pickPeriod(periods);
  // Phones skip the page View Transition (see PageTransition). Same
  // phone-class user-agent check the auth proxy uses; tablets count as desktop.
  const userAgent = (await headers()).get("user-agent") ?? "";
  const isPhone = /Mobi|Android|iPhone|iPod/i.test(userAgent);
  // Narrower than isPhone: Android tablets can be wide enough to need the
  // desktop nav. Everything else skips its code, which phones can't show.
  const hasDesktopNav = !/iPhone|iPod|Android.*Mobi/i.test(userAgent);
  const activeTransactions = transactions.filter((t) => t.deleted_at == null);
  const pendingApprovalCount = activeTransactions.filter((t) => t.pending_approval === true).length;
  // A split parent stores category_id: null too, but its real breakdown
  // lives in transaction_splits — it isn't actually uncategorized, so it's
  // excluded here the same way the Transactions page's own "Uncategorized"
  // filter excludes it.
  const splitParentIds = new Set(splits.map((s) => s.transaction_id));
  const uncategorizedCount = activeTransactions.filter(
    (t) => t.kind !== "transfer" && t.category_id === null && !splitParentIds.has(t.id),
  ).length;
  const user = session?.user ?? null;
  const profile = user ? await getCurrentUserProfile(user.id) : null;

  // A cheap fingerprint of the same `transactions` snapshot already fetched
  // above — free to compute here, and it's what FreshnessWatcher polls
  // against to notice the other person's writes mid-session.
  const freshnessSignature = activitySignature(transactions);

  const notificationIssues: NotificationIssue[] = [
    {
      key: "uncategorized",
      count: uncategorizedCount,
      label: uncategorizedCount === 1 ? "transaction needs a category" : "transactions need a category",
      href: "/transactions?flag=uncategorized",
    },
    {
      key: "pending",
      count: pendingApprovalCount,
      label: pendingApprovalCount === 1 ? "transaction waiting for approval" : "transactions waiting for approval",
      href: "/transactions?flag=pending",
    },
    {
      key: "bills-due",
      count: billsDueSoon,
      label: billsDueSoon === 1 ? "bill due in the next 5 days" : "bills due in the next 5 days",
      href: "/spending/recurring",
    },
    {
      key: "low-balance",
      count: lowBalanceCount,
      label: lowBalanceCount === 1 ? "account below its balance alert" : "accounts below their balance alert",
      href: "/accounts",
    },
  ];

  return (
    <ToastProvider>
      <GlobalShortcuts />
      <ShortcutsModal />
      <FreshnessWatcher initialSignature={freshnessSignature} />
      {addPeriod && !addPeriod.budget_locked_at && (
        <BudgetAutoLock periodStart={addPeriod.start_date} periodEnd={addPeriod.end_date} />
      )}
      <NotificationsProvider issues={notificationIssues} recap={recap}>
        <div className="flex min-h-full flex-1 flex-col lg:flex-row">
          {hasDesktopNav && (
            <Sidebar
              userEmail={user?.email ?? null}
              displayName={profile?.display_name ?? null}
              avatarUrl={profile?.avatar_url ?? null}
            />
          )}
          <div className="flex min-w-0 flex-1 flex-col">
            <Screen>
              <PullToRefresh>
                <div className="mx-auto max-w-[1600px]">
                  <PageTransition enabled={!isPhone}>{children}</PageTransition>
                </div>
              </PullToRefresh>
            </Screen>
          </div>
          {/* The assistant isn't offered on phones; on desktop it's also ⌘K search. */}
          {!isPhone && <FinancesChat />}
          <MobileBottomNav
            periodId={addPeriod?.id ?? null}
            accounts={accounts.filter((a) => a.is_active)}
            categories={categories}
          />
        </div>
      </NotificationsProvider>
    </ToastProvider>
  );
}
