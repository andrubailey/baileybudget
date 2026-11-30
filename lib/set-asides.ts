import { getTable } from "@/lib/snapshot";
import type { HouseholdSettings, Objective } from "@/lib/types";
import type { AccountWithBalance } from "@/lib/queries";

// Used until someone saves settings (or before migration 037 has run).
export const DEFAULT_SETTINGS: HouseholdSettings = {
  tithe_pct: 10,
  tax_pct: 25,
  monthly_goal_savings: null,
};

export async function getHouseholdSettings(): Promise<HouseholdSettings> {
  const rows = await getTable("household_settings");
  const row = rows[0];
  if (!row) return DEFAULT_SETTINGS;
  return {
    tithe_pct: Number(row.tithe_pct ?? DEFAULT_SETTINGS.tithe_pct),
    tax_pct: Number(row.tax_pct ?? DEFAULT_SETTINGS.tax_pct),
    monthly_goal_savings:
      row.monthly_goal_savings === null || row.monthly_goal_savings === undefined
        ? null
        : Number(row.monthly_goal_savings),
  };
}

export type SetAsides = {
  monthLabel: string;
  income: number;
  businessIncome: number;
  tithe: { due: number; done: number };
  taxes: { due: number; done: number };
  // Moved into savings accounts and paid toward personal loans this month.
  goals: { due: number | null; done: number };
};

const TITHE = /tithe|tith/i;
const TAX = /tax/i;

// What this calendar month's income asks to be set aside, and how much of it
// has been. Income is money that came into the household (an income entry
// on a regular account, filed under an income category or none); refunds
// filed under spending categories and money moved between our own accounts
// don't count.
//   - Tithe: tithe_pct of all income, against spending in a tithe category.
//   - Taxes: tax_pct of business income, against transfers into a tax
//     account plus payments in a tax category (estimated taxes).
//   - Goals: monthly_goal_savings, against transfers into personal savings
//     accounts and payments toward personal loans (not credit cards).
export async function getMonthSetAsides(
  settings: HouseholdSettings,
  accounts: AccountWithBalance[],
  today = new Date(),
): Promise<SetAsides> {
  const [transactions, categories] = await Promise.all([getTable("transactions"), getTable("categories")]);
  const month = today.toISOString().slice(0, 7);
  const categoryById = new Map(categories.map((c) => [c.id as string, c]));
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const isTaxAccount = (a: AccountWithBalance) => TAX.test(a.name);
  const isGoalAccount = (a: AccountWithBalance) =>
    !a.is_business &&
    !isTaxAccount(a) &&
    (a.is_debt ? a.account_type === "loan" : a.account_type === "savings");

  let income = 0;
  let businessIncome = 0;
  let titheDone = 0;
  let taxDone = 0;
  let goalsDone = 0;

  for (const t of transactions) {
    if (t.deleted_at || !String(t.txn_date).startsWith(month)) continue;
    const amount = Number(t.amount);
    const account = t.account_id ? accountById.get(t.account_id) : undefined;
    const category = t.category_id ? categoryById.get(t.category_id) : undefined;

    if (t.kind === "transfer") {
      const to = t.to_account_id ? accountById.get(t.to_account_id) : undefined;
      if (!to) continue;
      if (isTaxAccount(to)) taxDone += amount;
      else if (isGoalAccount(to)) goalsDone += amount;
      continue;
    }

    // A debt account stores a charge as income and a payment as expense.
    if (account?.is_debt) {
      if (t.kind === "expense" && isGoalAccount(account)) goalsDone += amount;
      if (t.kind === "income" && category && TITHE.test(category.name)) titheDone += amount;
      continue;
    }

    if (t.kind === "income") {
      if (category && category.kind !== "income") continue;
      income += amount;
      if (account?.is_business) businessIncome += amount;
    } else if (t.kind === "expense" && category) {
      if (TITHE.test(category.name)) titheDone += amount;
      else if (TAX.test(category.name)) taxDone += amount;
    }
  }

  return {
    monthLabel: new Date(`${month}-01T12:00:00Z`).toLocaleDateString("en-US", { month: "long", timeZone: "UTC" }),
    income,
    businessIncome,
    tithe: { due: (income * settings.tithe_pct) / 100, done: titheDone },
    taxes: { due: (businessIncome * settings.tax_pct) / 100, done: taxDone },
    goals: { due: settings.monthly_goal_savings, done: goalsDone },
  };
}

export type GoalStep = {
  objective: Objective;
  // What's left to put toward it; null when it has no amount (open-ended).
  remaining: number | null;
  // Progress from a linked account, when there is one.
  linked: { name: string; balance: number; goal: number } | null;
  // First of the month it should be done, at the monthly pace; null without
  // a pace or an amount.
  finish: string | null;
};

// The open goals in priority order — dated ones by due date, then the rest
// by name, numbers compared as numbers ("2." before "10.") — each with when
// it should be finished if monthly_goal_savings goes to one goal at a time,
// in order.
export function planGoals(
  objectives: Objective[],
  accounts: AccountWithBalance[],
  monthlySavings: number | null,
  today = new Date(),
): GoalStep[] {
  const open = objectives
    .filter((o) => o.status !== "Achieved")
    .sort(
      (a, b) =>
        (a.end_date ? 0 : 1) - (b.end_date ? 0 : 1) ||
        (a.end_date ?? "").localeCompare(b.end_date ?? "") ||
        a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }),
    );

  let runningTotal = 0;
  return open.map((objective) => {
    const account = objective.linked_account_id
      ? accounts.find((a) => a.id === objective.linked_account_id)
      : undefined;
    const linked =
      account && !account.is_debt && account.goal && account.goal > 0
        ? { name: account.name, balance: account.balance, goal: account.goal }
        : null;
    const target = objective.target_amount === null || objective.target_amount === undefined
      ? null
      : Number(objective.target_amount);
    const remaining = linked ? Math.max(0, linked.goal - linked.balance) : target;

    let finish: string | null = null;
    if (remaining !== null && monthlySavings && monthlySavings > 0) {
      runningTotal += remaining;
      const months = Math.max(0, Math.ceil(runningTotal / monthlySavings - 1e-9));
      const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + months, 1));
      finish = d.toISOString().slice(0, 10);
    }
    return { objective, remaining, linked, finish };
  });
}
