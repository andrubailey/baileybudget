import Link from "next/link";
import type { CategorySpend } from "@/lib/queries";
import { getCategoryIconKey } from "@/lib/category-icons";
import { CategoryIconGlyph } from "@/app/(app)/category-icon";
import { Money } from "@/app/(app)/money";
import { EmptyState } from "@/app/(app)/empty-state";

export const SCOPES = [
  { key: "all", label: "All" },
  { key: "personal", label: "Personal" },
  { key: "business", label: "Business" },
] as const;
export type ScopeKey = (typeof SCOPES)[number]["key"];

function amountFor(row: CategorySpend, scope: ScopeKey) {
  return scope === "personal" ? row.personal : scope === "business" ? row.business : row.personal + row.business;
}

// The Expenses tab's "what does a normal month cost, and where does it go"
// table: each category's monthly average and total over the chosen range,
// filterable to personal or business accounts. `months` is the range's
// length with the current month counted only as far as today, so a month
// that's still under way doesn't drag every average down.
export function CategoryAverages({
  rows,
  months,
  scope,
  scopeHref,
}: {
  rows: CategorySpend[];
  months: number;
  scope: ScopeKey;
  scopeHref: (scope: ScopeKey) => string;
}) {
  const shown = rows
    .map((row) => ({ ...row, amount: amountFor(row, scope) }))
    .filter((row) => Math.abs(row.amount) >= 0.005)
    .sort((a, b) => b.amount - a.amount);
  const total = shown.reduce((sum, row) => sum + row.amount, 0);
  // Bars are drawn against the biggest category, so the smaller ones are
  // still readable; the percentage beside each is its share of the total.
  const largest = Math.max(0, ...shown.map((row) => row.amount));

  return (
    <section className="card-flush animate-fade-in-up overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3.5 sm:px-6">
        <div>
          <p className="text-sm font-medium text-text">Average by category</p>
          <p className="text-metadata mt-0.5">
            Per month, across {months.toFixed(1)} months
          </p>
        </div>
        <div
          role="group"
          aria-label="Accounts"
          className="flex items-center gap-0.5 rounded-lg border border-border p-0.5"
        >
          {SCOPES.map((s) => (
            <Link
              key={s.key}
              href={scopeHref(s.key)}
              scroll={false}
              aria-current={s.key === scope ? "true" : undefined}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                s.key === scope ? "bg-bg text-text" : "text-text-faint hover:text-text"
              }`}
            >
              {s.label}
            </Link>
          ))}
        </div>
      </div>

      {shown.length === 0 ? (
        <div className="px-5 py-6 sm:px-6">
          <EmptyState message="No spending in this range." />
        </div>
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border">
              <th className="px-4 py-3 text-left font-medium text-text-muted sm:px-6">Category</th>
              <th className="px-3 py-3 text-right font-medium text-text-muted">Avg / mo</th>
              <th className="py-3 pr-4 pl-3 text-right font-medium text-text-muted sm:pr-6">Total</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((row) => {
              const share = total > 0 ? row.amount / total : 0;
              return (
                <tr key={row.categoryId ?? "uncategorized"} className="border-b border-border">
                  <td className="px-4 py-3 sm:px-6">
                    <div className="flex items-center gap-2.5">
                      <CategoryIconGlyph
                        iconKey={getCategoryIconKey(row.name, row.icon)}
                        size={16}
                        className="shrink-0 text-text-faint"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-medium text-text">{row.name}</p>
                        <div className="mt-1.5 flex items-center gap-2">
                          <div className="ui-progress-track max-w-28 flex-1">
                            <div
                              className="ui-progress-fill"
                              style={{
                                backgroundColor: "var(--text-faint)",
                                transform: `scaleX(${largest > 0 ? Math.max(0, Math.min(1, row.amount / largest)) : 0})`,
                              }}
                            />
                          </div>
                          <span className="tabular text-xs text-text-muted">{Math.round(share * 100)}%</span>
                        </div>
                      </div>
                    </div>
                  </td>
                  <td className="px-3 py-3 text-right align-top font-medium text-text">
                    <Money amount={row.amount / months} />
                  </td>
                  <td className="py-3 pr-4 pl-3 text-right align-top text-text-muted sm:pr-6">
                    <Money amount={row.amount} />
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" className="px-4 py-3.5 text-left font-semibold text-text sm:px-6">
                Total
              </th>
              <td className="px-3 py-3.5 text-right font-semibold text-text">
                <Money amount={total / months} />
              </td>
              <td className="py-3.5 pr-4 pl-3 text-right font-semibold text-text sm:pr-6">
                <Money amount={total} />
              </td>
            </tr>
          </tfoot>
        </table>
      )}
    </section>
  );
}
