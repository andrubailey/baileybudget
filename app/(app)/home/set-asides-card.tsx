import { Row, SectionHeader, StatusPill } from "@/components/ui";
import { wholeDollars } from "@/app/(app)/budget/month-plan";
import type { SetAsides } from "@/lib/set-asides";
import type { HouseholdSettings } from "@/lib/types";

const CARD = "rounded-(--radius-card) bg-(--bg-card) px-(--space-4) divide-y divide-(--border-subtle)";

// Within a dollar counts as done, so rounding never leaves "$0 left".
function Progress({ due, done }: { due: number; done: number }) {
  const left = due - done;
  if (due <= 0 && done <= 0) return <StatusPill tone="neutral">Nothing yet</StatusPill>;
  if (left < 1) return <StatusPill tone="positive">Done</StatusPill>;
  return <StatusPill tone="caution">{wholeDollars(left)} left</StatusPill>;
}

// Where this month's income should go before anything else: the tithe, the
// taxes on business income (nothing is withheld from it), and the monthly
// amount toward the goals. Each row shows what's due and what's been done,
// so a big payment landing doesn't get spent before it's split.
export function SetAsidesCard({ data, settings }: { data: SetAsides; settings: HouseholdSettings }) {
  return (
    <section>
      <SectionHeader title={`Set aside in ${data.monthLabel}`} />
      <p className="ui-caption ui-tabular -mt-(--space-1) mb-(--space-3)">
        {data.income > 0
          ? `${wholeDollars(data.income)} came in this month${
              data.businessIncome > 0 && data.businessIncome < data.income
                ? `, ${wholeDollars(data.businessIncome)} of it to the business`
                : ""
            }.`
          : "No income logged yet this month."}
      </p>
      <div className={CARD}>
        <Row
          title={`Tithe, ${settings.tithe_pct}% of income`}
          subtitle={`${wholeDollars(data.tithe.done)} given of ${wholeDollars(data.tithe.due)}`}
          value={<Progress due={data.tithe.due} done={data.tithe.done} />}
        />
        <Row
          title={`Taxes, ${settings.tax_pct}% of business income`}
          subtitle={`${wholeDollars(data.taxes.done)} moved to Tax Savings or paid, of ${wholeDollars(data.taxes.due)}`}
          value={<Progress due={data.taxes.due} done={data.taxes.done} />}
        />
        <Row
          title="Toward goals"
          subtitle={
            data.goals.due
              ? `${wholeDollars(data.goals.done)} saved or paid toward loans, of ${wholeDollars(data.goals.due)}`
              : `${wholeDollars(data.goals.done)} saved or paid toward loans. Set a monthly amount under Goals.`
          }
          value={data.goals.due ? <Progress due={data.goals.due} done={data.goals.done} /> : undefined}
        />
      </div>
    </section>
  );
}
