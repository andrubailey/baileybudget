import { cache } from "react";
import { createClient } from "@/lib/supabase/server";
import { snapshotClient } from "@/lib/snapshot";
import { getPeriods, pickPeriod } from "@/lib/periods";
import type {
  Account,
  AccountReconciliation,
  BudgetLine,
  CalendarEvent,
  Category,
  Objective,
  RecurringTransaction,
  Transaction,
  TransactionHistoryEntry,
} from "@/lib/types";

type SplitRow = {
  transaction_id: string;
  category_id: string | null;
  amount: number;
};

// Recurring bills due for a period that haven't been posted yet. Pure read
// against the cached snapshot — the insert lives in postRecurringForPeriod
// (called from a Server Action, since a write during render couldn't
// invalidate the cache). Skips entries that already have a transaction
// generated for this period (tracked via recurring_transaction_id).
//
// A rule only comes due on its own day: never before that date arrives, and
// never for a date on or before the day the rule was created — a rule added
// today for "the 5th" first posts on the next 5th, not immediately with a
// date already in the past (or a bill for later this month posted early).
export async function getDueRecurringRows(periodId: string) {
  const supabase = snapshotClient();
  const [{ data: period }, { data: recurring }, { data: existing }] = await Promise.all([
    supabase.from("periods").select("*").eq("id", periodId).single(),
    supabase
      .from("recurring_transactions")
      .select("*")
      .eq("is_active", true)
      .is("deleted_at", null),
    supabase
      .from("transactions")
      .select("recurring_transaction_id")
      .eq("period_id", periodId)
      .not("recurring_transaction_id", "is", null),
  ]);
  if (!period || !recurring || recurring.length === 0) return [];

  const alreadyGenerated = new Set(
    (existing ?? []).map((t: { recurring_transaction_id: string }) => t.recurring_transaction_id),
  );
  const periodStart = new Date(period.start_date + "T00:00:00");
  const year = periodStart.getFullYear();
  const month = periodStart.getMonth();

  const today = new Date().toISOString().slice(0, 10);
  const monthStr = String(month + 1).padStart(2, "0");
  const dateFor = (r: RecurringTransaction) =>
    `${year}-${monthStr}-${String(r.day_of_month).padStart(2, "0")}`;

  return (recurring as RecurringTransaction[])
    .filter((r) => {
      const date = dateFor(r);
      return !alreadyGenerated.has(r.id) && date <= today && date > r.created_at.slice(0, 10);
    })
    .map((r) => ({
      kind: r.kind,
      description: r.description,
      amount: r.amount,
      txn_date: dateFor(r),
      account_id: r.account_id,
      category_id: r.category_id,
      period_id: periodId,
      recurring_transaction_id: r.id,
    }));
}

// Inserts whatever getDueRecurringRows says is due. Only ever called from
// the generateRecurringForPeriod Server Action (which invalidates the
// snapshot afterward); re-running never double-creates.
export async function postRecurringForPeriod(periodId: string): Promise<number> {
  const due = await getDueRecurringRows(periodId);
  if (due.length === 0) return 0;
  const supabase = await createClient();
  // The snapshot can lag behind rows written outside the app, so what's due
  // is re-checked against the live table before anything is posted.
  const { data: posted } = await supabase
    .from("transactions")
    .select("recurring_transaction_id")
    .eq("period_id", periodId)
    .in(
      "recurring_transaction_id",
      due.map((r) => r.recurring_transaction_id),
    );
  const postedIds = new Set((posted ?? []).map((t) => t.recurring_transaction_id));
  const rows = due.filter((r) => !postedIds.has(r.recurring_transaction_id));
  if (rows.length === 0) return 0;
  const {
    data: { session },
  } = await supabase.auth.getSession();
  await supabase.from("transactions").insert(
    rows.map((r) => ({
      ...r,
      created_by: session?.user.id ?? null,
      created_by_email: session?.user.email ?? null,
    })),
  );
  return rows.length;
}

// Splits belong to transactions whose own category_id is null (the parent
// just holds the total). Folds split amounts into the same category-id ->
// amount accumulation used for non-split transactions.
async function applySplits(
  transactionIds: string[],
  actualByCategory: Map<string, number>,
) {
  if (transactionIds.length === 0) return;
  const supabase = snapshotClient();
  const { data: splits } = await supabase
    .from("transaction_splits")
    .select("transaction_id, category_id, amount")
    .in("transaction_id", transactionIds);

  for (const s of (splits ?? []) as SplitRow[]) {
    if (!s.category_id) continue;
    actualByCategory.set(
      s.category_id,
      (actualByCategory.get(s.category_id) ?? 0) + s.amount,
    );
  }
}

export type AccountWithBalance = Account & { balance: number };

// Supabase/PostgREST silently caps an unpaginated select at 1000 rows — past
// that, later pages just vanish from the result with no error. Once total
// transaction count crosses 1000 this under-counted every account's balance.
// Page through in fixed-size chunks so a growing history can never do that
// again.
const PAGE_SIZE = 1000;

// `cache()` memoizes per request (Server Component render / route handler),
// not across requests — several derived series (getAccountsWithBalances,
// getBalanceHistory, getNetWorthHistory, getDebtBalanceHistory) each need
// the full accounts table and/or the full transactions table, and a single
// page load routinely calls more than one of them together (the Overview
// page always awaits getNetWorthHistory and getBalanceHistory in the same
// Promise.all). Without this they'd each independently re-fetch — and for
// transactions, re-paginate through — the exact same rows every time.
const getAllAccountsRaw = cache(async () => {
  const supabase = snapshotClient();
  const { data, error } = await supabase
    .from("accounts")
    .select("*")
    .order("sort_order")
    .order("created_at");
  if (error) throw error;
  return data ?? [];
});

// The plain account rows, no balance math. For anything that only needs
// names/flags (the quick-add forms' account pickers) — getAccountsWithBalances
// paginates the entire transactions table to compute balances, which is far
// too much work to pay just to fill a dropdown.
export async function getAccounts(): Promise<Account[]> {
  return (await getAllAccountsRaw()) as Account[];
}

// Same sharing as getAllAccountsRaw — getCategories, getPlannedTotalsByPeriod,
// and getTopCategoryByMonth all need "every category" and previously each
// ran their own `.from("categories").select(...)`, which meant a single
// Reports page load fired 3 separate full-table category fetches.
const getAllCategoriesRaw = cache(async (): Promise<Category[]> => {
  const supabase = snapshotClient();
  const { data, error } = await supabase.from("categories").select("*");
  if (error) throw error;
  return data ?? [];
});

const fetchAllTransactionRows = cache(async (): Promise<
  {
    account_id: string | null;
    to_account_id: string | null;
    kind: string;
    amount: number;
    txn_date: string;
  }[]
> => {
  const supabase = snapshotClient();
  const rows: {
    account_id: string | null;
    to_account_id: string | null;
    kind: string;
    amount: number;
    txn_date: string;
  }[] = [];
  let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from("transactions")
      .select("account_id, to_account_id, kind, amount, txn_date")
      .is("deleted_at", null)
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE_SIZE) break;
    from += PAGE_SIZE;
  }
  return rows;
});

// A reconciliation adjustment moves an account's balance without being a
// transaction (see supabase/035_account_reconciliations.sql) — reconciling
// isn't spending, so it must stay out of Activity and out of every category
// total. The trade-off is that balances are no longer purely
// transaction-derived: every balance calculation has to fold these in, or the
// gap someone explicitly resolved would silently reopen.
export type AdjustmentEvent = {
  accountId: string;
  // Date the reconcile happened, so balance-over-time charts place it on the
  // day it was actually recorded rather than at the start of history.
  date: string;
  amount: number;
};

const fetchAdjustmentEvents = cache(async (): Promise<AdjustmentEvent[]> => {
  const { data } = await snapshotClient()
    .from("account_reconciliations")
    .select("account_id, reconciled_at, adjustment_amount");
  return (data ?? [])
    .map((r) => ({
      accountId: r.account_id as string,
      date: String(r.reconciled_at).slice(0, 10),
      amount: Number(r.adjustment_amount ?? 0),
    }))
    .filter((a) => a.amount !== 0)
    .sort((a, b) => a.date.localeCompare(b.date));
});

// Running sum of adjustments on or before `throughIso`, as a delta to apply
// to whatever the transaction walk produced. `sign` maps an account's own
// balance movement onto the total being accumulated: net-worth totals treat a
// debt account's balance as a liability, debt-only totals treat it as the
// figure itself.
function adjustmentsThrough(
  events: AdjustmentEvent[],
  throughIso: string,
  sign: (accountId: string) => number,
): number {
  let total = 0;
  for (const e of events) {
    if (e.date > throughIso) break;
    total += sign(e.accountId) * e.amount;
  }
  return total;
}

export async function getAccountsWithBalances(): Promise<AccountWithBalance[]> {
  const [accounts, transactions, adjustments] = await Promise.all([
    getAllAccountsRaw(),
    fetchAllTransactionRows(),
    fetchAdjustmentEvents(),
  ]);

  // A debt account's `balance` means "amount currently owed," not cash on
  // hand — the opposite sign convention from every other account. A charge/
  // payment logged directly on the account already accounts for that (kind
  // is flipped at entry time). A *transfer* doesn't know it's touching a
  // debt account, though: paying a card off is "money moves from checking
  // to the card," and generically that would credit the card's balance
  // (treating it like any other destination account gaining money) — which
  // is backwards, since paying it down should reduce what's owed, not
  // increase it. Flip the sign for whichever leg of the transfer lands on
  // a debt account.
  const isDebtAccount = new Map((accounts ?? []).map((a) => [a.id, a.is_debt]));

  const deltaByAccount = new Map<string, number>();
  for (const t of transactions ?? []) {
    if (t.kind === "transfer") {
      if (t.account_id) {
        const sign = isDebtAccount.get(t.account_id) ? 1 : -1;
        deltaByAccount.set(
          t.account_id,
          (deltaByAccount.get(t.account_id) ?? 0) + sign * t.amount,
        );
      }
      if (t.to_account_id) {
        const sign = isDebtAccount.get(t.to_account_id) ? -1 : 1;
        deltaByAccount.set(
          t.to_account_id,
          (deltaByAccount.get(t.to_account_id) ?? 0) + sign * t.amount,
        );
      }
      continue;
    }
    if (!t.account_id) continue;
    const delta = t.kind === "income" ? t.amount : -t.amount;
    deltaByAccount.set(
      t.account_id,
      (deltaByAccount.get(t.account_id) ?? 0) + delta,
    );
  }

  const adjustmentByAccount = new Map<string, number>();
  for (const a of adjustments) {
    adjustmentByAccount.set(
      a.accountId,
      (adjustmentByAccount.get(a.accountId) ?? 0) + a.amount,
    );
  }

  return (accounts ?? []).map((a) => ({
    ...a,
    balance:
      a.starting_balance +
      (deltaByAccount.get(a.id) ?? 0) +
      (adjustmentByAccount.get(a.id) ?? 0),
  }));
}

export type PeriodSummary = {
  income: number;
  expense: number;
  net: number;
  savingsRate: number | null;
};

// A debt account stores a charge as kind='income' (owe more) and a payment
// as kind='expense' (owe less) — inverted from every other account, needed
// so account-balance math (getAccountsWithBalances) works. Every place that
// aggregates "real" household income/expense has to undo that inversion, or
// a credit-card charge reads as income, and paying the card off double-
// counts as a second expense on top of the one already counted when it was
// charged. Reclassifies a transaction's kind for aggregation purposes; null
// means "don't count this at all" (a transfer, or a debt-account payment —
// the latter is money moving to pay down spending already counted, the
// same treatment a transfer between two of your own accounts gets).
const getDebtAccountIds = cache(async (): Promise<Set<string>> => {
  const accounts = await getAllAccountsRaw();
  return new Set(accounts.filter((a) => a.is_debt).map((a) => a.id));
});

function reclassifyKind(
  kind: string,
  account_id: string | null,
  debtAccountIds: Set<string>,
): "income" | "expense" | null {
  if (kind !== "income" && kind !== "expense") return null;
  const isDebt = account_id ? debtAccountIds.has(account_id) : false;
  if (!isDebt) return kind as "income" | "expense";
  return kind === "income" ? "expense" : null;
}

export async function getPeriodSummary(
  periodId: string,
): Promise<PeriodSummary> {
  const supabase = snapshotClient();
  const [{ data }, debtAccountIds] = await Promise.all([
    supabase
      .from("transactions")
      .select("kind, amount, account_id")
      .eq("period_id", periodId)
      .is("deleted_at", null),
    getDebtAccountIds(),
  ]);

  let income = 0;
  let expense = 0;
  for (const t of data ?? []) {
    const kind = reclassifyKind(t.kind, t.account_id, debtAccountIds);
    if (kind === "income") income += t.amount;
    else if (kind === "expense") expense += t.amount;
  }

  const net = income - expense;
  return {
    income,
    expense,
    net,
    savingsRate: income > 0 ? net / income : null,
  };
}

export type CategoryProgress = Category & {
  planned: number;
  // The part of `planned` carried in from last month (rollover categories).
  rolloverAmount?: number;
  actual: number;
  remaining: number;
  overBudget: boolean;
  transactions: {
    id: string;
    description: string;
    amount: number;
    txn_date: string;
  }[];
};

export async function getCategoryProgress(
  periodId: string,
): Promise<CategoryProgress[]> {
  const supabase = snapshotClient();

  const [
    { data: period },
    { data: categories },
    { data: budgetLines },
    { data: transactions },
    debtAccountIds,
  ] = await Promise.all([
    supabase.from("periods").select("*").eq("id", periodId).single(),
    supabase.from("categories").select("*").eq("kind", "expense").order("name"),
    supabase.from("budget_lines").select("*").eq("period_id", periodId),
    supabase
      .from("transactions")
      .select("id, category_id, amount, description, txn_date, account_id, kind")
      .eq("period_id", periodId)
      .in("kind", ["income", "expense"])
      .is("deleted_at", null)
      .order("txn_date", { ascending: false }),
    getDebtAccountIds(),
  ]);

  const plannedByCategory = new Map<string, number>();
  for (const line of (budgetLines ?? []) as BudgetLine[]) {
    plannedByCategory.set(line.category_id, line.planned_amount);
  }

  const actualByCategory = new Map<string, number>();
  const transactionsByCategory = new Map<
    string,
    { id: string; description: string; amount: number; txn_date: string }[]
  >();
  const splitTransactionIds: string[] = [];
  for (const t of (transactions ?? []) as Pick<
    Transaction,
    "id" | "category_id" | "amount" | "description" | "txn_date" | "account_id" | "kind"
  >[]) {
    // A debt-account payment isn't new spending (it's paying down a charge
    // already counted here when it happened), so it's excluded rather than
    // added as a second expense.
    if (reclassifyKind(t.kind, t.account_id, debtAccountIds) !== "expense") continue;
    if (!t.category_id) {
      splitTransactionIds.push(t.id);
      continue;
    }
    actualByCategory.set(
      t.category_id,
      (actualByCategory.get(t.category_id) ?? 0) + t.amount,
    );
    const list = transactionsByCategory.get(t.category_id) ?? [];
    list.push({
      id: t.id,
      description: t.description,
      amount: t.amount,
      txn_date: t.txn_date,
    });
    transactionsByCategory.set(t.category_id, list);
  }
  await applySplits(splitTransactionIds, actualByCategory);

  const rolloverCategories = ((categories ?? []) as Category[]).filter(
    (c) => c.rollover,
  );
  const rolloverByCategory = await getRolloverAmounts(
    period,
    rolloverCategories,
  );

  return ((categories ?? []) as Category[]).map((c) => {
    const planned =
      (plannedByCategory.get(c.id) ?? 0) + (rolloverByCategory.get(c.id) ?? 0);
    const actual = actualByCategory.get(c.id) ?? 0;
    return {
      ...c,
      planned,
      rolloverAmount: rolloverByCategory.get(c.id) ?? 0,
      actual,
      remaining: planned - actual,
      // Also flags spending with no plan behind it at all (planned = 0) —
      // unbudgeted spend is exactly as "over" as blowing past a real plan,
      // not exempt from the warning just because there was nothing to
      // compare it to.
      overBudget: !c.exclude_from_budget && actual > planned,
      transactions: transactionsByCategory.get(c.id) ?? [],
    };
  });
}

// For each rollover-enabled category, find the period immediately before
// `period` and carry forward any positive leftover (planned - actual) into
// this period's planned amount. Overspending never reduces next month.
async function getRolloverAmounts(
  period: { start_date: string } | null,
  rolloverCategories: Category[],
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (!period || rolloverCategories.length === 0) return result;

  const supabase = snapshotClient();
  const { data: prevPeriod } = await supabase
    .from("periods")
    .select("*")
    .lt("start_date", period.start_date)
    .order("start_date", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!prevPeriod) return result;

  const categoryIds = rolloverCategories.map((c) => c.id);
  const [{ data: prevBudgetLines }, { data: prevTransactions }, debtAccountIds] =
    await Promise.all([
      supabase
        .from("budget_lines")
        .select("category_id, planned_amount")
        .eq("period_id", prevPeriod.id)
        .in("category_id", categoryIds),
      supabase
        .from("transactions")
        .select("id, category_id, amount, account_id, kind")
        .eq("period_id", prevPeriod.id)
        .in("kind", ["income", "expense"])
        .is("deleted_at", null),
      getDebtAccountIds(),
    ]);

  const prevPlanned = new Map<string, number>();
  for (const line of prevBudgetLines ?? []) {
    prevPlanned.set(line.category_id, line.planned_amount);
  }
  const prevActual = new Map<string, number>();
  const splitIds: string[] = [];
  for (const t of prevTransactions ?? []) {
    if (reclassifyKind(t.kind, t.account_id, debtAccountIds) !== "expense") continue;
    if (!t.category_id) {
      splitIds.push(t.id);
      continue;
    }
    if (!categoryIds.includes(t.category_id)) continue;
    prevActual.set(
      t.category_id,
      (prevActual.get(t.category_id) ?? 0) + t.amount,
    );
  }
  await applySplits(splitIds, prevActual);

  for (const id of categoryIds) {
    const leftover = (prevPlanned.get(id) ?? 0) - (prevActual.get(id) ?? 0);
    if (leftover > 0) result.set(id, leftover);
  }
  return result;
}

// Money actively moved into a savings-type account during the range, minus
// any moved back out — a transfer to savings never shows up in income or
// expense (correctly — moving your own money around isn't earning or
// spending it), so income-minus-expense alone makes "how much did I save"
// look like zero even in a month where the household diligently transferred
// money into a savings account. Nets transfers between two savings accounts
// to zero, and skips deposits from unsurfaced starting balances.
export type SavingsTransferTotal = {
  net: number;
  // Gross totals, not net — a $5,000 withdrawal from one savings account
  // and an unrelated $75 deposit into another both stay visible here, since
  // collapsing straight to net (75 - 5000 = -4,925) hid the actual $5,000
  // withdrawal behind an unrelated small deposit elsewhere.
  deposited: number;
  withdrawn: number;
};

export async function getSavingsTransferTotal(
  start: string,
  end: string,
): Promise<SavingsTransferTotal> {
  const supabase = snapshotClient();
  const [accounts, { data: transactions }] = await Promise.all([
    getAllAccountsRaw(),
    supabase
      .from("transactions")
      .select("amount, account_id, to_account_id")
      .eq("kind", "transfer")
      .gte("txn_date", start)
      .lte("txn_date", end)
      .is("deleted_at", null),
  ]);

  const savingsIds = new Set(
    accounts.filter((a) => a.account_type === "savings").map((a) => a.id),
  );

  let deposited = 0;
  let withdrawn = 0;
  for (const t of transactions ?? []) {
    if (t.to_account_id && savingsIds.has(t.to_account_id)) deposited += t.amount;
    if (t.account_id && savingsIds.has(t.account_id)) withdrawn += t.amount;
  }
  return { net: deposited - withdrawn, deposited, withdrawn };
}

export async function getPeriodSummaryForRange(
  start: string,
  end: string,
): Promise<PeriodSummary> {
  const supabase = snapshotClient();
  const [{ data }, debtAccountIds] = await Promise.all([
    supabase
      .from("transactions")
      .select("kind, amount, account_id")
      .gte("txn_date", start)
      .lte("txn_date", end)
      .is("deleted_at", null),
    getDebtAccountIds(),
  ]);

  let income = 0;
  let expense = 0;
  for (const t of data ?? []) {
    const kind = reclassifyKind(t.kind, t.account_id, debtAccountIds);
    if (kind === "income") income += t.amount;
    else if (kind === "expense") expense += t.amount;
  }

  const net = income - expense;
  return {
    income,
    expense,
    net,
    savingsRate: income > 0 ? net / income : null,
  };
}

// Same shape as getCategoryProgress, but for an arbitrary date range instead
// of a single period — planned sums every month's budget_lines that overlaps
// the range (a single month for "this/last month", several for 90d/YTD).
export async function getCategoryProgressForRange(
  start: string,
  end: string,
): Promise<CategoryProgress[]> {
  const supabase = snapshotClient();

  const [
    { data: categories },
    { data: overlappingPeriods },
    { data: transactions },
    debtAccountIds,
  ] = await Promise.all([
    supabase.from("categories").select("*").eq("kind", "expense").order("name"),
    supabase
      .from("periods")
      .select("id")
      .lte("start_date", end)
      .gte("end_date", start),
    supabase
      .from("transactions")
      .select("id, category_id, amount, description, txn_date, account_id, kind")
      .in("kind", ["income", "expense"])
      .gte("txn_date", start)
      .lte("txn_date", end)
      .is("deleted_at", null)
      .order("txn_date", { ascending: false }),
    getDebtAccountIds(),
  ]);

  const periodIds = (overlappingPeriods ?? []).map((p) => p.id);
  const { data: budgetLines } = periodIds.length
    ? await supabase.from("budget_lines").select("*").in("period_id", periodIds)
    : { data: [] as BudgetLine[] };

  const plannedByCategory = new Map<string, number>();
  for (const line of (budgetLines ?? []) as BudgetLine[]) {
    plannedByCategory.set(
      line.category_id,
      (plannedByCategory.get(line.category_id) ?? 0) + line.planned_amount,
    );
  }

  const actualByCategory = new Map<string, number>();
  const transactionsByCategory = new Map<
    string,
    { id: string; description: string; amount: number; txn_date: string }[]
  >();
  const splitTransactionIds: string[] = [];
  for (const t of (transactions ?? []) as Pick<
    Transaction,
    "id" | "category_id" | "amount" | "description" | "txn_date" | "account_id" | "kind"
  >[]) {
    if (reclassifyKind(t.kind, t.account_id, debtAccountIds) !== "expense") continue;
    if (!t.category_id) {
      splitTransactionIds.push(t.id);
      continue;
    }
    actualByCategory.set(
      t.category_id,
      (actualByCategory.get(t.category_id) ?? 0) + t.amount,
    );
    const list = transactionsByCategory.get(t.category_id) ?? [];
    list.push({
      id: t.id,
      description: t.description,
      amount: t.amount,
      txn_date: t.txn_date,
    });
    transactionsByCategory.set(t.category_id, list);
  }
  await applySplits(splitTransactionIds, actualByCategory);

  return ((categories ?? []) as Category[]).map((c) => {
    const planned = plannedByCategory.get(c.id) ?? 0;
    const actual = actualByCategory.get(c.id) ?? 0;
    return {
      ...c,
      planned,
      actual,
      remaining: planned - actual,
      // Also flags spending with no plan behind it at all (planned = 0) —
      // unbudgeted spend is exactly as "over" as blowing past a real plan,
      // not exempt from the warning just because there was nothing to
      // compare it to.
      overBudget: !c.exclude_from_budget && actual > planned,
      transactions: transactionsByCategory.get(c.id) ?? [],
    };
  });
}

export type IncomeCategoryTotal = {
  id: string;
  name: string;
  icon: string | null;
  actual: number;
};

// Income has no "planned" concept in this app (budget_lines are only ever
// written for expense categories), so this is a much lighter sibling of
// getCategoryProgressForRange — just this range's actual total per income
// category, for a "share of income" bar rather than a "share of plan" one.
export async function getIncomeCategoryProgressForRange(
  start: string,
  end: string,
): Promise<IncomeCategoryTotal[]> {
  const supabase = snapshotClient();

  const [{ data: categories }, { data: transactions }, debtAccountIds] = await Promise.all([
    supabase.from("categories").select("*").eq("kind", "income").order("name"),
    supabase
      .from("transactions")
      .select("category_id, amount, account_id, kind")
      .in("kind", ["income", "expense"])
      .gte("txn_date", start)
      .lte("txn_date", end)
      .is("deleted_at", null),
    getDebtAccountIds(),
  ]);

  const actualByCategory = new Map<string, number>();
  for (const t of (transactions ?? []) as Pick<Transaction, "category_id" | "amount" | "account_id" | "kind">[]) {
    if (reclassifyKind(t.kind, t.account_id, debtAccountIds) !== "income") continue;
    if (!t.category_id) continue;
    actualByCategory.set(t.category_id, (actualByCategory.get(t.category_id) ?? 0) + t.amount);
  }

  return ((categories ?? []) as Category[]).map((c) => ({
    id: c.id,
    name: c.name,
    icon: c.icon,
    actual: actualByCategory.get(c.id) ?? 0,
  }));
}

export async function getTransactionsForRange(
  start: string,
  end: string,
): Promise<Transaction[]> {
  const supabase = snapshotClient();
  // Paginated — callers can pass a wide range (a full year via the reports
  // "custom" picker, say), and this household's transaction count is
  // already past PostgREST's 1000-row default cap, which would otherwise
  // silently drop the oldest matching rows with no error.
  const rows: Transaction[] = [];
  let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from("transactions")
      .select("*")
      .gte("txn_date", start)
      .lte("txn_date", end)
      .is("deleted_at", null)
      .order("txn_date", { ascending: false })
      .order("created_at", { ascending: false })
      .range(from, from + 999);
    if (error) throw error;
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) break;
    from += 1000;
  }
  return rows;
}

export type MonthlyTotal = { month: string; income: number; expense: number };

// One row per calendar month in [start, end], even a month with zero
// activity, so a year-to-date chart never silently skips a quiet month.
export async function getMonthlyTotals(
  start: string,
  end: string,
): Promise<MonthlyTotal[]> {
  const supabase = snapshotClient();
  const [{ data, error }, debtAccountIds] = await Promise.all([
    supabase
      .from("transactions")
      .select("kind, amount, txn_date, account_id")
      .gte("txn_date", start)
      .lte("txn_date", end)
      .is("deleted_at", null)
      .in("kind", ["income", "expense"]),
    getDebtAccountIds(),
  ]);
  if (error) throw error;

  const byMonth = new Map<string, { income: number; expense: number }>();
  for (const t of data ?? []) {
    const kind = reclassifyKind(t.kind, t.account_id, debtAccountIds);
    if (!kind) continue;
    const month = t.txn_date.slice(0, 7);
    const bucket = byMonth.get(month) ?? { income: 0, expense: 0 };
    if (kind === "income") bucket.income += t.amount;
    else bucket.expense += t.amount;
    byMonth.set(month, bucket);
  }

  const months: MonthlyTotal[] = [];
  const cursor = new Date(`${start.slice(0, 7)}-01T00:00:00Z`);
  const endCursor = new Date(`${end.slice(0, 7)}-01T00:00:00Z`);
  while (cursor <= endCursor) {
    const key = cursor.toISOString().slice(0, 7);
    months.push({
      month: key,
      ...(byMonth.get(key) ?? { income: 0, expense: 0 }),
    });
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return months;
}

export type MonthlyCashFlow = MonthlyTotal & { transfers: number };

// Income, spending, and transfer volume per calendar month in [start, end],
// zero-filled like getMonthlyTotals, for the Reports page's tabs.
export async function getMonthlyCashFlow(
  start: string,
  end: string,
): Promise<MonthlyCashFlow[]> {
  const supabase = snapshotClient();
  const [{ data, error }, debtAccountIds] = await Promise.all([
    supabase
      .from("transactions")
      .select("kind, amount, txn_date, account_id")
      .gte("txn_date", start)
      .lte("txn_date", end)
      .is("deleted_at", null),
    getDebtAccountIds(),
  ]);
  if (error) throw error;

  const byMonth = new Map<string, { income: number; expense: number; transfers: number }>();
  for (const t of data ?? []) {
    const month = t.txn_date.slice(0, 7);
    const bucket = byMonth.get(month) ?? { income: 0, expense: 0, transfers: 0 };
    if (t.kind === "transfer") {
      bucket.transfers += t.amount;
    } else {
      const kind = reclassifyKind(t.kind, t.account_id, debtAccountIds);
      if (kind === "income") bucket.income += t.amount;
      else if (kind === "expense") bucket.expense += t.amount;
    }
    byMonth.set(month, bucket);
  }

  const months: MonthlyCashFlow[] = [];
  const cursor = new Date(`${start.slice(0, 7)}-01T00:00:00Z`);
  const endCursor = new Date(`${end.slice(0, 7)}-01T00:00:00Z`);
  while (cursor <= endCursor) {
    const key = cursor.toISOString().slice(0, 7);
    months.push({
      month: key,
      ...(byMonth.get(key) ?? { income: 0, expense: 0, transfers: 0 }),
    });
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return months;
}

export type CategorySpend = {
  categoryId: string | null;
  name: string;
  icon: string | null;
  personal: number;
  business: number;
};

// Spending per expense category in [start, end], split by whether it left a
// business account or a personal one, for the Reports page's "average by
// category" table. Counts the same transactions getMonthlyCashFlow's expense
// total does (debt charges in, debt payments and transfers out), so the
// table's total matches the Expenses tab. A split transaction counts under
// each split's category; an expense with no category and no splits lands in
// an "Uncategorized" row (categoryId null).
export async function getCategorySpendForRange(
  start: string,
  end: string,
): Promise<CategorySpend[]> {
  const supabase = snapshotClient();
  const [{ data, error }, accounts, categories, debtAccountIds] = await Promise.all([
    supabase
      .from("transactions")
      .select("id, kind, amount, account_id, category_id")
      .in("kind", ["income", "expense"])
      .gte("txn_date", start)
      .lte("txn_date", end)
      .is("deleted_at", null),
    getAllAccountsRaw(),
    getAllCategoriesRaw(),
    getDebtAccountIds(),
  ]);
  if (error) throw error;

  const businessAccountIds = new Set(accounts.filter((a) => a.is_business).map((a) => a.id));
  const byCategory = new Map<string | null, { personal: number; business: number }>();
  const add = (categoryId: string | null, isBusiness: boolean, amount: number) => {
    const bucket = byCategory.get(categoryId) ?? { personal: 0, business: 0 };
    if (isBusiness) bucket.business += amount;
    else bucket.personal += amount;
    byCategory.set(categoryId, bucket);
  };

  const uncategorized: { id: string; amount: number; isBusiness: boolean }[] = [];
  for (const t of data ?? []) {
    if (reclassifyKind(t.kind, t.account_id, debtAccountIds) !== "expense") continue;
    const isBusiness = t.account_id ? businessAccountIds.has(t.account_id) : false;
    if (t.category_id) add(t.category_id, isBusiness, t.amount);
    else uncategorized.push({ id: t.id, amount: t.amount, isBusiness });
  }

  if (uncategorized.length > 0) {
    const { data: splits } = await supabase
      .from("transaction_splits")
      .select("transaction_id, category_id, amount")
      .in(
        "transaction_id",
        uncategorized.map((t) => t.id),
      );
    const splitTotal = new Map<string, number>();
    for (const s of (splits ?? []) as SplitRow[]) {
      splitTotal.set(s.transaction_id, (splitTotal.get(s.transaction_id) ?? 0) + s.amount);
    }
    const parentById = new Map(uncategorized.map((t) => [t.id, t]));
    for (const s of (splits ?? []) as SplitRow[]) {
      add(s.category_id, parentById.get(s.transaction_id)?.isBusiness ?? false, s.amount);
    }
    // Whatever the splits don't cover (or a transaction with none at all)
    // still left the account, so it stays in the total as uncategorized.
    for (const t of uncategorized) {
      const rest = t.amount - (splitTotal.get(t.id) ?? 0);
      if (Math.abs(rest) >= 0.005) add(null, t.isBusiness, rest);
    }
  }

  const categoryById = new Map(categories.map((c) => [c.id, c]));
  return [...byCategory].map(([categoryId, totals]) => {
    const category = categoryId ? categoryById.get(categoryId) : undefined;
    return {
      categoryId,
      name: category?.name ?? "Uncategorized",
      icon: category?.icon ?? null,
      ...totals,
    };
  });
}

export type RecurringVsOther = { recurring: number; other: number };

// Splits each month's expense total into "recurring" (linked to a
// recurring_transactions entry) vs. everything else, so a chart can show
// how much of a month's spend is fixed bills vs. discretionary.
export async function getRecurringVsOtherByMonth(
  start: string,
  end: string,
): Promise<Map<string, RecurringVsOther>> {
  const supabase = snapshotClient();
  const [{ data, error }, debtAccountIds] = await Promise.all([
    supabase
      .from("transactions")
      .select("amount, txn_date, recurring_transaction_id, account_id, kind")
      .in("kind", ["income", "expense"])
      .gte("txn_date", start)
      .lte("txn_date", end)
      .is("deleted_at", null),
    getDebtAccountIds(),
  ]);
  if (error) throw error;

  const byMonth = new Map<string, RecurringVsOther>();
  for (const t of data ?? []) {
    if (reclassifyKind(t.kind, t.account_id, debtAccountIds) !== "expense") continue;
    const month = t.txn_date.slice(0, 7);
    const bucket = byMonth.get(month) ?? { recurring: 0, other: 0 };
    if (t.recurring_transaction_id) bucket.recurring += t.amount;
    else bucket.other += t.amount;
    byMonth.set(month, bucket);
  }
  return byMonth;
}

// Sum of planned amounts (expense categories only) for a set of periods, so
// a chart can show "planned" alongside "actual" per month.
export async function getPlannedTotalsByPeriod(
  periodIds: string[],
): Promise<Map<string, number>> {
  if (periodIds.length === 0) return new Map();
  const supabase = snapshotClient();
  const [{ data: lines, error }, categories] = await Promise.all([
    supabase
      .from("budget_lines")
      .select("period_id, category_id, planned_amount")
      .in("period_id", periodIds),
    getAllCategoriesRaw(),
  ]);
  if (error) throw error;

  const expenseCategoryIds = new Set(
    categories.filter((c) => c.kind === "expense").map((c) => c.id),
  );
  const byPeriod = new Map<string, number>();
  for (const l of lines ?? []) {
    if (!expenseCategoryIds.has(l.category_id)) continue;
    byPeriod.set(
      l.period_id,
      (byPeriod.get(l.period_id) ?? 0) + l.planned_amount,
    );
  }
  return byPeriod;
}

// Same cumulative-balance approach as getNetWorthHistory, but scoped to
// is_debt accounts only and NOT netting out transfers — a transfer into a
// specific debt account changes that account's own balance even though it
// doesn't move total household net worth.
export async function getDebtBalanceHistory(): Promise<NetWorthPoint[]> {
  const supabase = snapshotClient();
  const [accounts, { data: periods }, transactions, adjustments] =
    await Promise.all([
      getAllAccountsRaw(),
      supabase
        .from("periods")
        .select("*")
        .order("start_date", { ascending: true }),
      fetchAllTransactionRows(),
      fetchAdjustmentEvents(),
    ]);

  const debtAccountIds = new Set(
    accounts.filter((a) => a.is_debt).map((a) => a.id),
  );
  const balanceByAccount = new Map<string, number>();
  for (const a of accounts) {
    if (debtAccountIds.has(a.id))
      balanceByAccount.set(a.id, a.starting_balance);
  }

  const sorted = transactions
    .slice()
    .sort((a, b) => a.txn_date.localeCompare(b.txn_date));
  let txnIndex = 0;
  const points: NetWorthPoint[] = [];

  for (const period of (periods ?? []) as {
    id: string;
    name: string;
    end_date: string;
  }[]) {
    while (
      txnIndex < sorted.length &&
      sorted[txnIndex].txn_date <= period.end_date
    ) {
      const t = sorted[txnIndex];
      if (t.kind === "transfer") {
        // `balanceByAccount` only ever holds debt accounts here, so every
        // match below is one — and a transfer's effect on "amount owed" is
        // the opposite of what it'd be on a normal account: money moving
        // OUT of a card (a cash advance) increases what's owed, and money
        // moving IN (a payment) decreases it.
        if (t.account_id && balanceByAccount.has(t.account_id)) {
          balanceByAccount.set(
            t.account_id,
            balanceByAccount.get(t.account_id)! + t.amount,
          );
        }
        if (t.to_account_id && balanceByAccount.has(t.to_account_id)) {
          balanceByAccount.set(
            t.to_account_id,
            balanceByAccount.get(t.to_account_id)! - t.amount,
          );
        }
      } else if (t.account_id && balanceByAccount.has(t.account_id)) {
        const delta = t.kind === "income" ? t.amount : -t.amount;
        balanceByAccount.set(
          t.account_id,
          balanceByAccount.get(t.account_id)! + delta,
        );
      }
      txnIndex += 1;
    }
    // Here the accumulated figure IS the amount owed, so an adjustment
    // applies with its own sign — and only for the debt accounts in the map.
    const total =
      [...balanceByAccount.values()].reduce((sum, v) => sum + v, 0) +
      adjustmentsThrough(adjustments, period.end_date, (id) =>
        debtAccountIds.has(id) ? 1 : 0,
      );
    points.push({
      periodId: period.id,
      periodName: period.name,
      endDate: period.end_date,
      netWorth: total,
    });
  }

  return points;
}

export type TopCategoryByMonth = {
  month: string;
  categoryId: string;
  categoryName: string;
  categoryIcon: string | null;
  amount: number;
} | null;

// The single biggest expense category per month, for a "what drove the
// spike" callout next to the income/expense chart.
export async function getTopCategoryByMonth(
  start: string,
  end: string,
): Promise<Map<string, TopCategoryByMonth>> {
  const supabase = snapshotClient();
  const [{ data: rows, error }, categories, debtAccountIds] = await Promise.all([
    supabase
      .from("transactions")
      .select("amount, txn_date, category_id, account_id, kind")
      .in("kind", ["income", "expense"])
      .not("category_id", "is", null)
      .gte("txn_date", start)
      .lte("txn_date", end)
      .is("deleted_at", null),
    getAllCategoriesRaw(),
    getDebtAccountIds(),
  ]);
  if (error) throw error;

  const nameById = new Map(categories.map((c) => [c.id, c.name]));
  const iconById = new Map(categories.map((c) => [c.id, c.icon ?? null]));
  const byMonthCategory = new Map<string, Map<string, number>>();
  for (const t of rows ?? []) {
    if (reclassifyKind(t.kind, t.account_id, debtAccountIds) !== "expense") continue;
    const month = t.txn_date.slice(0, 7);
    const byCategory = byMonthCategory.get(month) ?? new Map<string, number>();
    byCategory.set(
      t.category_id!,
      (byCategory.get(t.category_id!) ?? 0) + t.amount,
    );
    byMonthCategory.set(month, byCategory);
  }

  const result = new Map<string, TopCategoryByMonth>();
  for (const [month, byCategory] of byMonthCategory) {
    let top: { categoryId: string; amount: number } | null = null;
    for (const [categoryId, amount] of byCategory) {
      // A household's own "Transfers" category (money moved to savings,
      // between accounts, etc.) isn't spending — it shouldn't win "what
      // drove this month's spike" just because it nets large.
      if (/transfer/i.test(nameById.get(categoryId) ?? "")) continue;
      if (!top || amount > top.amount) top = { categoryId, amount };
    }
    result.set(
      month,
      top
        ? {
            month,
            categoryId: top.categoryId,
            categoryName: nameById.get(top.categoryId) ?? "—",
            categoryIcon: iconById.get(top.categoryId) ?? null,
            amount: top.amount,
          }
        : null,
    );
  }
  return result;
}

export type CategoryMonthSpend = { month: string; amount: number };

// Per-month spend for one expense category over the last `months` calendar
// months (oldest first, current month last), zero-filled so a quiet month
// still shows up. Backs the category detail panel's "spent last month",
// "monthly average", and month-by-month bars. Split transactions (whose
// categories live on transaction_splits rows, not the parent) aren't counted.
export async function getCategoryHistory(
  categoryId: string,
  months = 6,
): Promise<CategoryMonthSpend[]> {
  const supabase = snapshotClient();
  const now = new Date();
  const startDate = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1),
  );
  const start = startDate.toISOString().slice(0, 10);
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0))
    .toISOString()
    .slice(0, 10);

  const [{ data, error }, debtAccountIds] = await Promise.all([
    supabase
      .from("transactions")
      .select("amount, txn_date, account_id, kind")
      .eq("category_id", categoryId)
      .in("kind", ["income", "expense"])
      .gte("txn_date", start)
      .lte("txn_date", end)
      .is("deleted_at", null),
    getDebtAccountIds(),
  ]);
  if (error) throw error;

  const byMonth = new Map<string, number>();
  for (const t of data ?? []) {
    if (reclassifyKind(t.kind, t.account_id, debtAccountIds) !== "expense") continue;
    const month = t.txn_date.slice(0, 7);
    byMonth.set(month, (byMonth.get(month) ?? 0) + t.amount);
  }

  const result: CategoryMonthSpend[] = [];
  for (let i = 0; i < months; i++) {
    const d = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth() + i, 1));
    const key = d.toISOString().slice(0, 7);
    result.push({ month: key, amount: byMonth.get(key) ?? 0 });
  }
  return result;
}

export async function getCategories(): Promise<Category[]> {
  const categories = await getAllCategoriesRaw();
  return [...categories].sort(
    (a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name),
  );
}

export async function getObjectives(): Promise<Objective[]> {
  const supabase = snapshotClient();
  const { data, error } = await supabase
    .from("objectives")
    .select("*")
    .is("deleted_at", null)
    .order("start_date", { ascending: true, nullsFirst: false })
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data ?? [];
}

export async function getCalendarEvents(): Promise<CalendarEvent[]> {
  const supabase = snapshotClient();
  const { data, error } = await supabase
    .from("calendar_events")
    .select("*")
    .is("deleted_at", null)
    .order("event_date", { ascending: true });
  if (error) throw error;
  return data ?? [];
}

export type SplitDetail = { category_id: string | null; amount: number };

// A split transaction stores category_id: null on the parent row, which
// otherwise looks identical to a plain uncategorized transaction — this lets
// the transactions table tell the two apart and show what it's split into.
export async function getSplitsByTransaction(
  transactionIds: string[],
): Promise<Map<string, SplitDetail[]>> {
  if (transactionIds.length === 0) return new Map();
  const supabase = snapshotClient();
  const { data, error } = await supabase
    .from("transaction_splits")
    .select("transaction_id, category_id, amount")
    .in("transaction_id", transactionIds);
  if (error) throw error;

  const byTransaction = new Map<string, SplitDetail[]>();
  for (const s of data ?? []) {
    const list = byTransaction.get(s.transaction_id) ?? [];
    list.push({ category_id: s.category_id, amount: s.amount });
    byTransaction.set(s.transaction_id, list);
  }
  return byTransaction;
}

export async function getTransactions(
  periodId: string,
): Promise<Transaction[]> {
  const supabase = snapshotClient();
  const { data } = await supabase
    .from("transactions")
    .select("*")
    .eq("period_id", periodId)
    .is("deleted_at", null)
    .order("txn_date", { ascending: false })
    .order("created_at", { ascending: false });
  return data ?? [];
}

// Every transaction across all periods, newest first — the Transactions
// page's "All time" view (e.g. one account's full history).
export async function getAllTransactions(): Promise<Transaction[]> {
  const supabase = snapshotClient();
  const { data } = await supabase
    .from("transactions")
    .select("*")
    .is("deleted_at", null)
    .order("txn_date", { ascending: false })
    .order("created_at", { ascending: false });
  return data ?? [];
}

// Soft-deleted transactions, most recently deleted first — backs a
// "recently deleted" recovery view so a stray bulk-delete (which explicitly
// isn't undoable in bulk from its own toast) or a missed single-delete undo
// window isn't actually the end of the line.
export async function getDeletedTransactions(limit = 50): Promise<Transaction[]> {
  const supabase = snapshotClient();
  const { data } = await supabase
    .from("transactions")
    .select("*")
    .not("deleted_at", "is", null)
    .order("deleted_at", { ascending: false })
    .limit(limit);
  return data ?? [];
}

// An account's own history for its detail panel — either side of a
// transfer counts (a transfer into this account is still something that
// happened to it), which the snapshot query builder can't express as a
// single eq() filter, so this pulls every transaction and filters in memory
// like the rest of this file's ad hoc aggregations do.
export async function getRecentTransactionsForAccount(
  accountId: string,
  limit = 8,
): Promise<Transaction[]> {
  const all = await getAllTransactions();
  return all
    .filter((t) => t.account_id === accountId || t.to_account_id === accountId)
    .slice(0, limit);
}

// Same account, same exact amount, within 2 days either way — catches the
// classic "we both logged it" double-entry without being so loose it flags
// unrelated same-amount purchases weeks apart.
export async function findPossibleDuplicateTransactions(
  account_id: string,
  amount: number,
  txn_date: string,
  excludeId?: string,
): Promise<
  Pick<
    Transaction,
    "id" | "description" | "amount" | "txn_date" | "created_by_email"
  >[]
> {
  if (!account_id || !amount || !txn_date) return [];
  const supabase = snapshotClient();

  const center = new Date(`${txn_date}T00:00:00Z`);
  const before = new Date(center);
  before.setUTCDate(before.getUTCDate() - 2);
  const after = new Date(center);
  after.setUTCDate(after.getUTCDate() + 2);
  const iso = (d: Date) => d.toISOString().slice(0, 10);

  let query = supabase
    .from("transactions")
    .select("id, description, amount, txn_date, created_by_email")
    .eq("account_id", account_id)
    .eq("amount", amount)
    .gte("txn_date", iso(before))
    .lte("txn_date", iso(after))
    .is("deleted_at", null);

  if (excludeId) query = query.neq("id", excludeId);

  const { data } = await query;
  return data ?? [];
}

export type TransactionSearchResult = {
  id: string;
  kind: Transaction["kind"];
  description: string;
  notes: string | null;
  amount: number;
  txn_date: string;
  period_id: string;
  category_name: string | null;
  account_name: string | null;
  to_account_name: string | null;
};

// Backs the ⌘K command palette's transaction search — matches description,
// notes, category name, account name, or an exact dollar amount, across
// every non-deleted transaction ever logged (not scoped to one period),
// since "find the specific transaction" only works if it can find it
// anywhere.
export async function searchTransactions(
  rawQuery: string,
): Promise<TransactionSearchResult[]> {
  const q = rawQuery.trim();
  if (q.length < 2) return [];
  const supabase = await createClient();

  // Commas/parens are syntactically significant in PostgREST's `.or()`
  // mini-language — strip them out of the user-typed query so they can't be
  // (mis)interpreted as extra filter clauses instead of literal text.
  const safe = q.replace(/[,()]/g, " ").trim();
  if (!safe) return [];

  const [{ data: matchingCategories }, { data: matchingAccounts }] =
    await Promise.all([
      supabase.from("categories").select("id, name").ilike("name", `%${safe}%`),
      supabase.from("accounts").select("id, name").ilike("name", `%${safe}%`),
    ]);
  const categoryIds = (matchingCategories ?? []).map((c) => c.id);
  const accountIds = (matchingAccounts ?? []).map((a) => a.id);

  // A query that's purely a number (e.g. "64.20" or "$64.20") also matches
  // on exact amount — the single most common way to remember a transaction.
  const numeric = Number(safe.replace(/[^0-9.]/g, ""));
  const hasAmount = /\d/.test(safe) && Number.isFinite(numeric) && numeric > 0;

  const orParts = [`description.ilike.%${safe}%`, `notes.ilike.%${safe}%`];
  if (categoryIds.length > 0) {
    orParts.push(`category_id.in.(${categoryIds.join(",")})`);
  }
  if (accountIds.length > 0) {
    orParts.push(`account_id.in.(${accountIds.join(",")})`);
    orParts.push(`to_account_id.in.(${accountIds.join(",")})`);
  }
  if (hasAmount) {
    orParts.push(`amount.eq.${numeric}`);
  }

  const { data, error } = await supabase
    .from("transactions")
    .select(
      "id, kind, description, notes, amount, txn_date, period_id, account_id, to_account_id, category_id",
    )
    .is("deleted_at", null)
    .or(orParts.join(","))
    .order("txn_date", { ascending: false })
    .limit(20);

  if (error) {
    console.error("searchTransactions failed:", error);
    return [];
  }

  // Enrich with names for display — reuse whichever category/account rows
  // we already fetched above for the id-matching, and only fetch the
  // (usually few) additional ones referenced by results but not matched by
  // name themselves (e.g. searching "Whole Foods" matches by description,
  // but the result still needs its category's name to display).
  const categoryById = new Map((matchingCategories ?? []).map((c) => [c.id, c.name]));
  const accountById = new Map((matchingAccounts ?? []).map((a) => [a.id, a.name]));
  const rows = data ?? [];
  const missingCategoryIds = [
    ...new Set(
      rows
        .map((t) => t.category_id)
        .filter((id): id is string => !!id && !categoryById.has(id)),
    ),
  ];
  const missingAccountIds = [
    ...new Set(
      rows
        .flatMap((t) => [t.account_id, t.to_account_id])
        .filter((id): id is string => !!id && !accountById.has(id)),
    ),
  ];
  const [{ data: extraCategories }, { data: extraAccounts }] = await Promise.all([
    missingCategoryIds.length > 0
      ? supabase.from("categories").select("id, name").in("id", missingCategoryIds)
      : Promise.resolve({ data: [] as { id: string; name: string }[] }),
    missingAccountIds.length > 0
      ? supabase.from("accounts").select("id, name").in("id", missingAccountIds)
      : Promise.resolve({ data: [] as { id: string; name: string }[] }),
  ]);
  for (const c of extraCategories ?? []) categoryById.set(c.id, c.name);
  for (const a of extraAccounts ?? []) accountById.set(a.id, a.name);

  return rows.map((t) => ({
    id: t.id,
    kind: t.kind,
    description: t.description,
    notes: t.notes,
    amount: t.amount,
    txn_date: t.txn_date,
    period_id: t.period_id,
    category_name: t.category_id ? (categoryById.get(t.category_id) ?? null) : null,
    account_name: t.account_id ? (accountById.get(t.account_id) ?? null) : null,
    to_account_name: t.to_account_id ? (accountById.get(t.to_account_id) ?? null) : null,
  }));
}

export type AccountSearchResult = { id: string; name: string };
export type CategorySearchResult = { id: string; name: string; kind: "income" | "expense" };

// The ⌘K palette's search only ever matched transactions, so finding the
// account or category record itself — not a transaction that happens to
// reference it — meant navigating there by hand. This gives search a direct
// hit on either, same query text as searchTransactions above.
export async function searchAccountsAndCategories(rawQuery: string): Promise<{
  accounts: AccountSearchResult[];
  categories: CategorySearchResult[];
}> {
  const q = rawQuery.trim();
  if (q.length < 2) return { accounts: [], categories: [] };
  const supabase = await createClient();
  const safe = q.replace(/[,()]/g, " ").trim();
  if (!safe) return { accounts: [], categories: [] };

  const [{ data: accounts }, { data: categories }] = await Promise.all([
    supabase.from("accounts").select("id, name").ilike("name", `%${safe}%`).limit(5),
    supabase.from("categories").select("id, name, kind").ilike("name", `%${safe}%`).limit(5),
  ]);
  return { accounts: accounts ?? [], categories: categories ?? [] };
}

export async function getRecurringTransactions(): Promise<
  RecurringTransaction[]
> {
  const supabase = snapshotClient();
  const { data, error } = await supabase
    .from("recurring_transactions")
    .select("*")
    .is("deleted_at", null)
    .order("day_of_month");
  if (error) throw error;
  return data ?? [];
}

// Which recurring items already have a generated transaction in this period,
// so the Recurring page can show a reconciliation status instead of just a
// static list that's disconnected from what's actually been posted.
export async function getPostedRecurringIds(
  periodId: string,
): Promise<Set<string>> {
  const supabase = snapshotClient();
  const { data, error } = await supabase
    .from("transactions")
    .select("recurring_transaction_id")
    .eq("period_id", periodId)
    .not("recurring_transaction_id", "is", null)
    .is("deleted_at", null);
  if (error) throw error;
  return new Set((data ?? []).map((t) => t.recurring_transaction_id as string));
}

export type NetWorthPoint = {
  periodId: string;
  periodName: string;
  endDate: string;
  netWorth: number;
};

// Cumulative balance across all accounts as of the end of each period,
// oldest first, for a balance-over-time chart.
export async function getNetWorthHistory(): Promise<NetWorthPoint[]> {
  const supabase = snapshotClient();
  const [accounts, { data: periods }, transactions, adjustments] =
    await Promise.all([
      getAllAccountsRaw(),
      supabase
        .from("periods")
        .select("*")
        .order("start_date", { ascending: true }),
      fetchAllTransactionRows(),
      fetchAdjustmentEvents(),
    ]);

  // Active-only, matching how the dashboard's "Net Worth" figure this
  // feeds a trend comparison for is computed — otherwise a deactivated
  // account's starting balance and history keep permanently inflating (or
  // deflating) every past period's net worth even though that account no
  // longer counts toward the current total, corrupting the up/down trend.
  const activeAccountIds = new Set(
    accounts.filter((a) => a.is_active).map((a) => a.id),
  );
  // A debt account's balance is money owed — a liability, not an asset — so
  // it subtracts from net worth instead of adding, both for its starting
  // balance and for every charge/payment logged directly on it afterward
  // (a charge = kind "income" = owe more = net worth down; a payment =
  // kind "expense" = owe less = net worth up — the opposite of what those
  // kinds mean for a normal account). Transfers stay untouched below: they
  // already net to zero for total net worth regardless of which side is a
  // debt account, so they're correctly skipped entirely already.
  const debtAccountIds = new Set(
    accounts.filter((a) => a.is_debt).map((a) => a.id),
  );
  const startingTotal = accounts
    .filter((a) => a.is_active)
    .reduce(
      (sum, a) => sum + (a.is_debt ? -a.starting_balance : a.starting_balance),
      0,
    );
  // A reconciliation adjustment moves the account's own balance; for a net
  // worth total that means the opposite direction on a debt account, and
  // nothing at all for an inactive one (whose history is excluded above).
  const netWorthAdjustmentSign = (accountId: string) =>
    !activeAccountIds.has(accountId)
      ? 0
      : debtAccountIds.has(accountId)
        ? -1
        : 1;
  const sorted = transactions
    .filter((t) => t.account_id !== null && activeAccountIds.has(t.account_id))
    .slice()
    .sort((a, b) => a.txn_date.localeCompare(b.txn_date));

  let runningTotal = startingTotal;
  let txnIndex = 0;
  const points: NetWorthPoint[] = [];

  for (const period of (periods ?? []) as {
    id: string;
    name: string;
    end_date: string;
  }[]) {
    while (
      txnIndex < sorted.length &&
      sorted[txnIndex].txn_date <= period.end_date
    ) {
      const t = sorted[txnIndex];
      const isDebt = t.account_id !== null && debtAccountIds.has(t.account_id);
      if (t.kind === "income") runningTotal += isDebt ? -t.amount : t.amount;
      else if (t.kind === "expense") runningTotal += isDebt ? t.amount : -t.amount;
      txnIndex += 1;
    }
    points.push({
      periodId: period.id,
      periodName: period.name,
      endDate: period.end_date,
      netWorth:
        runningTotal +
        adjustmentsThrough(adjustments, period.end_date, netWorthAdjustmentSign),
    });
  }

  return points;
}

export type BalancePoint = { date: string; balance: number };

// Daily running total balance across every account for the last `days` days
// (today inclusive), for a small balance-over-time sparkline.
export async function getBalanceHistory(days: number): Promise<BalancePoint[]> {
  const [accounts, transactions, adjustments] = await Promise.all([
    getAllAccountsRaw(),
    fetchAllTransactionRows(),
    fetchAdjustmentEvents(),
  ]);

  // Match the "Net Worth" figure this graphs — activeAccounts only, so
  // a deactivated/closed account (and its transaction history) doesn't keep
  // dragging the line even though it's excluded from the headline number.
  const activeAccountIds = new Set(
    accounts.filter((a) => a.is_active).map((a) => a.id),
  );
  // See getNetWorthHistory just above — a debt account's balance is a
  // liability, so it (and every charge/payment on it) subtracts from this
  // total instead of adding, the opposite of what "income"/"expense" mean
  // on a normal account. Transfers already net to zero for the total either
  // way, so they're correctly left untouched below.
  const debtAccountIds = new Set(
    accounts.filter((a) => a.is_debt).map((a) => a.id),
  );
  const startingTotal = accounts
    .filter((a) => a.is_active)
    .reduce(
      (sum, a) => sum + (a.is_debt ? -a.starting_balance : a.starting_balance),
      0,
    );
  // A reconciliation adjustment moves the account's own balance; for a net
  // worth total that means the opposite direction on a debt account, and
  // nothing at all for an inactive one (whose history is excluded above).
  const netWorthAdjustmentSign = (accountId: string) =>
    !activeAccountIds.has(accountId)
      ? 0
      : debtAccountIds.has(accountId)
        ? -1
        : 1;
  const sorted = transactions
    .filter((t) => t.account_id !== null && activeAccountIds.has(t.account_id))
    .slice()
    .sort((a, b) => a.txn_date.localeCompare(b.txn_date));

  const todayIso = new Date().toISOString().slice(0, 10);
  const end = new Date(`${todayIso}T00:00:00Z`);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - (days - 1));
  const startIso = start.toISOString().slice(0, 10);

  // Fold in every transaction that happened before the window starts, so the
  // first point reflects the real running balance rather than starting_balance.
  let runningTotal = startingTotal;
  let txnIndex = 0;
  while (txnIndex < sorted.length && sorted[txnIndex].txn_date < startIso) {
    const t = sorted[txnIndex];
    const isDebt = t.account_id !== null && debtAccountIds.has(t.account_id);
    if (t.kind === "income") runningTotal += isDebt ? -t.amount : t.amount;
    else if (t.kind === "expense") runningTotal += isDebt ? t.amount : -t.amount;
    txnIndex += 1;
  }

  const points: BalancePoint[] = [];
  for (const d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const iso = d.toISOString().slice(0, 10);
    while (txnIndex < sorted.length && sorted[txnIndex].txn_date <= iso) {
      const t = sorted[txnIndex];
      const isDebt = t.account_id !== null && debtAccountIds.has(t.account_id);
      if (t.kind === "income") runningTotal += isDebt ? -t.amount : t.amount;
      else if (t.kind === "expense") runningTotal += isDebt ? t.amount : -t.amount;
      txnIndex += 1;
    }
    points.push({
      date: iso,
      balance:
        runningTotal +
        adjustmentsThrough(adjustments, iso, netWorthAdjustmentSign),
    });
  }

  return points;
}

export type BudgetGridRow = {
  category: Category;
  plannedByPeriod: Map<string, number>;
};

// Categories x periods matrix of planned amounts for multi-month planning.
export async function getBudgetGrid(
  periodIds: string[],
): Promise<BudgetGridRow[]> {
  const supabase = snapshotClient();
  const [{ data: categories }, { data: budgetLines }] = await Promise.all([
    supabase.from("categories").select("*").eq("kind", "expense").order("name"),
    periodIds.length
      ? supabase.from("budget_lines").select("*").in("period_id", periodIds)
      : Promise.resolve({ data: [] as BudgetLine[] }),
  ]);

  const byCategory = new Map<string, Map<string, number>>();
  for (const line of (budgetLines ?? []) as BudgetLine[]) {
    const map = byCategory.get(line.category_id) ?? new Map<string, number>();
    map.set(line.period_id, line.planned_amount);
    byCategory.set(line.category_id, map);
  }

  return ((categories ?? []) as Category[]).map((category) => ({
    category,
    plannedByPeriod: byCategory.get(category.id) ?? new Map<string, number>(),
  }));
}

// Suggests a category based on the most common category previously used for
// transactions with a similar (case-insensitive, exact-match) description.
export async function suggestCategoryForDescription(
  description: string,
): Promise<string | null> {
  const trimmed = description.trim();
  if (!trimmed) return null;
  const supabase = snapshotClient();
  const { data } = await supabase
    .from("transactions")
    .select("category_id")
    .ilike("description", trimmed)
    .not("category_id", "is", null)
    .is("deleted_at", null)
    .order("created_at", { ascending: false })
    .limit(20);

  if (!data || data.length === 0) return null;
  const counts = new Map<string, number>();
  for (const row of data) {
    if (!row.category_id) continue;
    counts.set(row.category_id, (counts.get(row.category_id) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [categoryId, count] of counts) {
    if (count > bestCount) {
      best = categoryId;
      bestCount = count;
    }
  }
  return best;
}

// Money left to freely spend this period: what's still unspent of the
// planned budget, minus bills that haven't posted yet this month. Only
// counts recurring items dated later than today that haven't already
// generated a transaction this period, so already-posted bills (already
// reflected in `actual`) aren't subtracted twice.
export async function getSafeToSpend(periodId: string): Promise<number> {
  const supabase = snapshotClient();
  const [categoryProgress, { data: period }] = await Promise.all([
    getCategoryProgress(periodId),
    supabase.from("periods").select("*").eq("id", periodId).single(),
  ]);

  const remainingBudget = categoryProgress.reduce(
    (sum, c) => sum + Math.max(0, c.remaining),
    0,
  );
  if (!period) return remainingBudget;

  const today = new Date().toISOString().slice(0, 10);
  const isCurrentPeriod =
    period.start_date <= today && period.end_date >= today;
  if (!isCurrentPeriod) return remainingBudget;

  const todayDay = Number(today.slice(8, 10));
  const [{ data: recurring }, postedIds] = await Promise.all([
    supabase
      .from("recurring_transactions")
      .select("id, amount, day_of_month")
      .eq("kind", "expense")
      .eq("is_active", true)
      .is("deleted_at", null)
      .gt("day_of_month", todayDay),
    getPostedRecurringIds(periodId),
  ]);

  const upcoming = (recurring ?? [])
    .filter((r) => !postedIds.has(r.id))
    .reduce((sum, r) => sum + r.amount, 0);

  return remainingBudget - upcoming;
}

export type UpcomingBill = {
  id: string;
  description: string;
  amount: number;
  day_of_month: number;
  account_id: string | null;
  category_id: string | null;
  due: boolean;
};

// Active expense bills that haven't posted yet this period, for a dashboard
// "what's coming up" glance — `due` (day_of_month already passed but no
// transaction generated) surfaces before merely `upcoming` ones.
export async function getUpcomingBills(
  periodId: string,
): Promise<UpcomingBill[]> {
  const supabase = snapshotClient();
  const todayDay = Number(new Date().toISOString().slice(8, 10));
  const [{ data: recurring }, postedIds] = await Promise.all([
    supabase
      .from("recurring_transactions")
      .select("id, description, amount, day_of_month, account_id, category_id")
      .eq("kind", "expense")
      .eq("is_active", true)
      .is("deleted_at", null),
    getPostedRecurringIds(periodId),
  ]);

  return (recurring ?? [])
    .filter((r) => !postedIds.has(r.id))
    .map((r) => ({ ...r, due: r.day_of_month <= todayDay }))
    .sort((a, b) => {
      if (a.due !== b.due) return a.due ? -1 : 1;
      return a.day_of_month - b.day_of_month;
    });
}

// How many days from today until this rule's next occurrence — unlike the
// `due` flag above (same-period-only: "has day_of_month passed yet"), this
// crosses the month boundary, so a bill due the 3rd is correctly "5 days
// out" when today is the 28th instead of reading as already-passed.
function daysUntilNextOccurrence(dayOfMonth: number, today: Date): number {
  const year = today.getFullYear();
  const month = today.getMonth();
  const daysInThisMonth = new Date(year, month + 1, 0).getDate();
  const diffThisMonth = Math.min(dayOfMonth, daysInThisMonth) - today.getDate();
  if (diffThisMonth >= 0) return diffThisMonth;

  const daysInNextMonth = new Date(year, month + 2, 0).getDate();
  return daysInThisMonth - today.getDate() + Math.min(dayOfMonth, daysInNextMonth);
}

// Count of active expense bills posting within the next `days` days, for the
// notifications' "bills due soon" line — a forward-looking nudge
// distinct from the Recurring page's own Upcoming/Posted badge, which only
// answers "has this posted yet this period," not "how soon."
export async function getBillsDueSoonCount(days = 5): Promise<number> {
  const periods = await getPeriods();
  const period = pickPeriod(periods);
  if (!period) return 0;

  const supabase = snapshotClient();
  const [{ data: recurring }, postedIds] = await Promise.all([
    supabase
      .from("recurring_transactions")
      .select("id, day_of_month")
      .eq("kind", "expense")
      .eq("is_active", true)
      .is("deleted_at", null),
    getPostedRecurringIds(period.id),
  ]);

  const today = new Date();
  return (recurring ?? []).filter((r) => {
    if (postedIds.has(r.id)) return false;
    const daysUntil = daysUntilNextOccurrence(r.day_of_month, today);
    return daysUntil <= days;
  }).length;
}

// Count of active, non-debt accounts currently below their own low-balance
// threshold — the account card's "Below your $X alert" pill (account-list.tsx)
// only surfaces this to whoever happens to be looking at that card; this
// powers a banner version that's visible without opening the Accounts page.
export async function getLowBalanceAccountCount(): Promise<number> {
  const accounts = await getAccountsWithBalances();
  return accounts.filter(
    (a) => a.is_active && !a.is_debt && a.low_balance_alert !== null && a.balance < a.low_balance_alert,
  ).length;
}

export type RecurringPricePoint = { txn_date: string; amount: number };

// Amount history for a single recurring bill, oldest first, drawn from the
// transactions it actually generated — surfaces creeping price changes
// (e.g. a subscription that went up twice this year).
export async function getRecurringPriceHistory(
  recurringId: string,
): Promise<RecurringPricePoint[]> {
  const supabase = snapshotClient();
  const { data } = await supabase
    .from("transactions")
    .select("txn_date, amount")
    .eq("recurring_transaction_id", recurringId)
    .is("deleted_at", null)
    .order("txn_date", { ascending: true });
  return data ?? [];
}

export async function getTransactionHistory(
  transactionId: string,
): Promise<TransactionHistoryEntry[]> {
  const supabase = snapshotClient();
  const { data, error } = await supabase
    .from("transaction_history")
    .select("*")
    .eq("transaction_id", transactionId)
    .order("edited_at", { ascending: false });
  if (error) throw error;
  return data ?? [];
}

export type MonthlyFlowPoint = {
  periodId: string;
  label: string;
  income: number;
  expense: number;
};

// Income/expense totals per period, oldest first, for the Money Flow bar
// chart — separate from getNetWorthHistory, which tracks cumulative balance
// rather than each month's flow.
export async function getMonthlyFlow(limit = 12): Promise<MonthlyFlowPoint[]> {
  const supabase = snapshotClient();
  const { data: periods } = await supabase
    .from("periods")
    .select("id, name, start_date")
    .order("start_date", { ascending: false })
    .limit(limit);

  const ordered = (periods ?? []).slice().reverse();
  const periodIds = ordered.map((p) => p.id);

  // One transactions fetch for every period in view instead of one
  // getPeriodSummary() call (its own transactions query) per period — same
  // class of fix as getNetWorthHistory/getDebtBalanceHistory's single-fetch
  // approach.
  const [{ data: rows }, debtAccountIds] = await Promise.all([
    periodIds.length
      ? supabase
          .from("transactions")
          .select("period_id, kind, amount, account_id")
          .in("period_id", periodIds)
          .is("deleted_at", null)
      : Promise.resolve({ data: [] }),
    getDebtAccountIds(),
  ]);

  const byPeriod = new Map<string, { income: number; expense: number }>();
  for (const t of rows ?? []) {
    if (!t.period_id) continue;
    const kind = reclassifyKind(t.kind, t.account_id, debtAccountIds);
    if (!kind) continue;
    const entry = byPeriod.get(t.period_id) ?? { income: 0, expense: 0 };
    if (kind === "income") entry.income += t.amount;
    else entry.expense += t.amount;
    byPeriod.set(t.period_id, entry);
  }

  return ordered.map((p) => ({
    periodId: p.id,
    label: p.name.split(" ")[0]?.slice(0, 3) ?? p.name,
    income: byPeriod.get(p.id)?.income ?? 0,
    expense: byPeriod.get(p.id)?.expense ?? 0,
  }));
}

export type CategoryAnomaly = {
  categoryId: string;
  name: string;
  icon: string | null;
  actual: number;
  average: number;
  pctAboveAverage: number;
};

// A category is charged 4 months (0 the other 2), a trailing average zero-
// filled to 6 months would always read as "unusual" the moment it's used at
// all — averaging only over the months it actually saw spending answers "is
// this month bigger than usual for this category" instead of "is this
// category used more than every other month."
const ANOMALY_TRAILING_MONTHS = 6;
const ANOMALY_MIN_MONTHS_WITH_DATA = 3;
const ANOMALY_MIN_AVERAGE = 20;
const ANOMALY_THRESHOLD = 1.4;

// Flags expense categories running well above their own recent pattern this
// period — not above a budget number someone may have typed in once and
// never revisited, but above what this household has actually spent in that
// category the last several months. Split-transaction amounts (parent row
// has category_id: null) aren't attributed to any single category here,
// same simplification getCategoryHistory makes.
export async function getCategoryAnomalies(
  periodStart: string,
  periodEnd: string,
): Promise<CategoryAnomaly[]> {
  const supabase = snapshotClient();
  const periodStartDate = new Date(`${periodStart}T00:00:00Z`);
  const trailingStart = new Date(
    Date.UTC(
      periodStartDate.getUTCFullYear(),
      periodStartDate.getUTCMonth() - ANOMALY_TRAILING_MONTHS,
      1,
    ),
  )
    .toISOString()
    .slice(0, 10);

  const [{ data, error }, debtAccountIds, categories] = await Promise.all([
    supabase
      .from("transactions")
      .select("category_id, amount, txn_date, account_id, kind")
      .gte("txn_date", trailingStart)
      .lte("txn_date", periodEnd)
      .is("deleted_at", null),
    getDebtAccountIds(),
    getAllCategoriesRaw(),
  ]);
  if (error) throw error;

  const categoryById = new Map(categories.map((c) => [c.id, c]));
  const currentByCategory = new Map<string, number>();
  const priorMonthlyByCategory = new Map<string, Map<string, number>>();

  for (const t of data ?? []) {
    if (reclassifyKind(t.kind, t.account_id, debtAccountIds) !== "expense") continue;
    if (!t.category_id) continue;
    if (t.txn_date >= periodStart && t.txn_date <= periodEnd) {
      currentByCategory.set(t.category_id, (currentByCategory.get(t.category_id) ?? 0) + t.amount);
    } else {
      const month = t.txn_date.slice(0, 7);
      const monthly = priorMonthlyByCategory.get(t.category_id) ?? new Map<string, number>();
      monthly.set(month, (monthly.get(month) ?? 0) + t.amount);
      priorMonthlyByCategory.set(t.category_id, monthly);
    }
  }

  const results: CategoryAnomaly[] = [];
  for (const [categoryId, actual] of currentByCategory) {
    const category = categoryById.get(categoryId);
    if (!category) continue;
    const monthly = priorMonthlyByCategory.get(categoryId);
    if (!monthly || monthly.size < ANOMALY_MIN_MONTHS_WITH_DATA) continue;
    const values = [...monthly.values()];
    const average = values.reduce((sum, v) => sum + v, 0) / values.length;
    if (average < ANOMALY_MIN_AVERAGE) continue;
    if (actual < average * ANOMALY_THRESHOLD) continue;
    results.push({
      categoryId,
      name: category.name,
      icon: category.icon,
      actual,
      average,
      pctAboveAverage: Math.round(((actual - average) / average) * 100),
    });
  }

  return results.sort((a, b) => b.pctAboveAverage - a.pctAboveAverage);
}

export type UndeclaredRecurringGroup = {
  key: string;
  description: string;
  accountId: string | null;
  kind: "income" | "expense";
  occurrenceCount: number;
  averageAmount: number;
  lastAmount: number;
  lastDate: string;
  // The most recent occurrence's transaction id — createRecurringFromTransaction
  // uses it to seed a real recurring rule (description/amount/account/day
  // all derived from that one row) when the user confirms.
  lastTransactionId: string;
};

const RECURRING_LOOKBACK_MONTHS = 5;
const RECURRING_MIN_OCCURRENCES = 3;
const RECURRING_AMOUNT_TOLERANCE = 0.2;
const RECURRING_STALE_AFTER_DAYS = 45;

// Same-merchant, same-account charges that have landed 3+ separate months
// in a row at roughly the same amount, with no recurring_transactions rule
// behind them — the "we're quietly paying for this every month and never
// formally flagged it" list, distinct from (and not a subset of) whatever
// was manually marked recurring via the "Make this recurring" checkbox.
export async function getUndeclaredRecurring(): Promise<UndeclaredRecurringGroup[]> {
  const supabase = snapshotClient();
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - RECURRING_LOOKBACK_MONTHS, 1))
    .toISOString()
    .slice(0, 10);

  const { data, error } = await supabase
    .from("transactions")
    .select("id, description, amount, txn_date, account_id, kind")
    .in("kind", ["income", "expense"])
    .gte("txn_date", start)
    .is("recurring_transaction_id", null)
    .is("deleted_at", null)
    .order("txn_date", { ascending: true });
  if (error) throw error;

  const groups = new Map<
    string,
    {
      description: string;
      accountId: string | null;
      kind: "income" | "expense";
      rows: { id: string; txn_date: string; amount: number }[];
    }
  >();
  for (const t of (data ?? []) as {
    id: string;
    description: string;
    amount: number;
    txn_date: string;
    account_id: string | null;
    kind: "income" | "expense";
  }[]) {
    const key = `${t.kind}|${t.account_id ?? ""}|${t.description.trim().toLowerCase()}`;
    const group = groups.get(key) ?? {
      description: t.description,
      accountId: t.account_id,
      kind: t.kind,
      rows: [],
    };
    group.rows.push({ id: t.id, txn_date: t.txn_date, amount: t.amount });
    groups.set(key, group);
  }

  const today = new Date().toISOString().slice(0, 10);
  const results: UndeclaredRecurringGroup[] = [];
  for (const [key, group] of groups) {
    if (group.rows.length < RECURRING_MIN_OCCURRENCES) continue;
    const months = new Set(group.rows.map((r) => r.txn_date.slice(0, 7)));
    if (months.size < RECURRING_MIN_OCCURRENCES) continue;

    const amounts = group.rows.map((r) => r.amount);
    const average = amounts.reduce((sum, v) => sum + v, 0) / amounts.length;
    const withinTolerance = amounts.every(
      (a) => Math.abs(a - average) <= average * RECURRING_AMOUNT_TOLERANCE + 1,
    );
    if (!withinTolerance) continue;

    const last = group.rows[group.rows.length - 1];
    const daysSinceLast =
      (new Date(`${today}T00:00:00Z`).getTime() - new Date(`${last.txn_date}T00:00:00Z`).getTime()) /
      86_400_000;
    if (daysSinceLast > RECURRING_STALE_AFTER_DAYS) continue;

    results.push({
      key,
      description: group.description,
      accountId: group.accountId,
      kind: group.kind,
      occurrenceCount: group.rows.length,
      averageAmount: average,
      lastAmount: last.amount,
      lastDate: last.txn_date,
      lastTransactionId: last.id,
    });
  }

  return results.sort((a, b) => b.occurrenceCount - a.occurrenceCount);
}

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

// One account's reconcile history, newest first — the reconcile sheet shows
// the last check ("confirmed 3 days ago") and the notes on any past gaps.
export async function getReconciliationsForAccount(
  accountId: string,
  limit = 12,
): Promise<AccountReconciliation[]> {
  const { data } = await snapshotClient()
    .from("account_reconciliations")
    .select("*")
    .eq("account_id", accountId)
    .order("reconciled_at", { ascending: false })
    .limit(limit);
  return (data ?? []) as AccountReconciliation[];
}

// Latest reconcile per account, for the Accounts list's freshness stamps.
// Read from the whole-table snapshot and reduced in memory, like the rest of
// this file's aggregations — a 2-person household's reconcile log stays tiny.
export async function getLatestReconciliationByAccount(): Promise<
  Map<string, AccountReconciliation>
> {
  const { data } = await snapshotClient()
    .from("account_reconciliations")
    .select("*")
    .order("reconciled_at", { ascending: false });
  const latest = new Map<string, AccountReconciliation>();
  for (const row of (data ?? []) as AccountReconciliation[]) {
    if (!latest.has(row.account_id)) latest.set(row.account_id, row);
  }
  return latest;
}

// The window to hunt through when the entered balance doesn't match: every
// transaction touching this account since the last reconcile. Either leg of a
// transfer counts, and an entry logged late (created after the reconcile but
// dated before it) is included too — that's exactly the kind of row that
// causes the gap in the first place.
export async function getTransactionsSinceReconcile(
  accountId: string,
  since: { date: string; at: string } | null,
  limit = 60,
): Promise<Transaction[]> {
  const all = await getAllTransactions();
  return all
    .filter((t) => t.account_id === accountId || t.to_account_id === accountId)
    .filter(
      (t) =>
        !since || t.txn_date >= since.date || t.created_at > since.at,
    )
    .slice(0, limit);
}

export type MerchantSuggestion = {
  description: string;
  categoryId: string | null;
  accountId: string | null;
  lastAmount: number;
  count: number;
};

// One-tap chips for the add sheet. Most entries repeat, so ranking by how
// often a merchant has been used recently beats an alphabetical list: score
// is the number of uses in the last 120 days, with the most recent use
// breaking ties. Each suggestion carries the category and account that
// merchant landed in most recently, so tapping a chip fills all three.
export async function getFrequentMerchants(
  limit = 8,
): Promise<MerchantSuggestion[]> {
  const all = await getAllTransactions();
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 120);
  const cutoffIso = cutoff.toISOString().slice(0, 10);

  const byName = new Map<
    string,
    MerchantSuggestion & { lastDate: string }
  >();
  // getAllTransactions() is already newest-first, so the first sighting of a
  // name is its most recent one — that's the category/account/amount to keep.
  for (const t of all) {
    if (t.kind !== "expense") continue;
    if (t.txn_date < cutoffIso) continue;
    const name = t.description.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    const existing = byName.get(key);
    if (existing) {
      existing.count += 1;
      continue;
    }
    byName.set(key, {
      description: name,
      categoryId: t.category_id,
      accountId: t.account_id,
      lastAmount: t.amount,
      count: 1,
      lastDate: t.txn_date,
    });
  }

  return [...byName.values()]
    .sort((a, b) => b.count - a.count || b.lastDate.localeCompare(a.lastDate))
    .slice(0, limit)
    .map((m) => ({
      description: m.description,
      categoryId: m.categoryId,
      accountId: m.accountId,
      lastAmount: m.lastAmount,
      count: m.count,
    }));
}
