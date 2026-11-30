"use client";

import { useRef, useState } from "react";
import { Sheet } from "@/components/ui";
import { updateHouseholdSettings } from "@/app/actions";
import { useToast } from "@/app/(app)/toast";
import type { HouseholdSettings } from "@/lib/types";

function sanitize(input: string): string {
  let cleaned = input.replace(/[^\d.]/g, "");
  const firstDot = cleaned.indexOf(".");
  if (firstDot !== -1) cleaned = cleaned.slice(0, firstDot + 1) + cleaned.slice(firstDot + 1).replace(/\./g, "");
  return cleaned;
}

const FIELD =
  "ui-tabular w-full rounded-(--radius-field) bg-(--bg-card-subtle) px-(--space-3) py-(--space-3) text-(length:--text-body) text-(--text-primary) outline-none";

// The set-aside plan: how much a month goes toward the goals (which sets
// every goal's finish date) and the tithe and tax percentages.
export function GoalPlanButton({ settings }: { settings: HouseholdSettings }) {
  const showToast = useToast();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [monthly, setMonthly] = useState(settings.monthly_goal_savings ? String(settings.monthly_goal_savings) : "");
  const [tithe, setTithe] = useState(String(settings.tithe_pct));
  const [tax, setTax] = useState(String(settings.tax_pct));
  const monthlyRef = useRef<HTMLInputElement>(null);

  async function save() {
    if (saving) return;
    setSaving(true);
    const fd = new FormData();
    fd.set("monthly_goal_savings", monthly);
    fd.set("tithe_pct", tithe);
    fd.set("tax_pct", tax);
    const result = await updateHouseholdSettings(fd);
    setSaving(false);
    if (!result.ok) {
      showToast(result.error ? `Couldn't save: ${result.error}` : "Couldn't save");
      return;
    }
    setOpen(false);
    showToast("Plan saved");
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        className="ui-pressable ui-caption font-medium text-(--text-primary) underline underline-offset-2"
      >
        {settings.monthly_goal_savings ? "Change" : "Set a monthly amount"}
      </button>
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        title="Set-aside plan"
        initialFocus={monthlyRef}
        footer={
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving}
            className="ui-pressable w-full rounded-(--radius-field) bg-(--text-primary) px-(--space-4) py-(--space-4) text-(length:--text-body) font-semibold text-(--bg-card) disabled:opacity-50"
          >
            {saving ? "Saving…" : "Save"}
          </button>
        }
      >
        <label className="block">
          <span className="ui-label block pb-(--space-2)">Toward goals each month</span>
          <span className="flex items-center gap-(--space-2) rounded-(--radius-field) bg-(--bg-card-subtle) px-(--space-3)">
            <span className="ui-body text-(--text-tertiary)">$</span>
            <input
              ref={monthlyRef}
              value={monthly}
              onChange={(e) => setMonthly(sanitize(e.target.value))}
              inputMode="decimal"
              autoComplete="off"
              placeholder="1000"
              className={`${FIELD} px-0`}
            />
          </span>
          <span className="ui-caption block pt-(--space-2)">
            Goes to one goal at a time, in order. Each goal&apos;s finish date comes from this.
          </span>
        </label>
        <div className="grid grid-cols-2 gap-(--space-3) pt-(--space-5)">
          <label className="block">
            <span className="ui-label block pb-(--space-2)">Tithe, % of income</span>
            <input value={tithe} onChange={(e) => setTithe(sanitize(e.target.value))} inputMode="decimal" className={FIELD} />
          </label>
          <label className="block">
            <span className="ui-label block pb-(--space-2)">Taxes, % of business</span>
            <input value={tax} onChange={(e) => setTax(sanitize(e.target.value))} inputMode="decimal" className={FIELD} />
          </label>
        </div>
      </Sheet>
    </>
  );
}
