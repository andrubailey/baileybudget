-- Goal amounts and the household's set-aside plan.
--
-- target_amount: how much a goal still needs once it's this goal's turn
-- (the next step's money, not a running total). A goal linked to an account
-- with a goal of its own tracks that instead. Null for open-ended goals.
alter table objectives add column if not exists target_amount numeric(12,2);

-- One row for the whole household: what share of income goes to tithe and to
-- taxes, and how much a month goes toward the goals. The goals' finish dates
-- are worked out from monthly_goal_savings.
create table if not exists household_settings (
  id boolean primary key default true check (id),
  tithe_pct numeric(5,2) not null default 10,
  tax_pct numeric(5,2) not null default 25,
  monthly_goal_savings numeric(12,2),
  updated_at timestamptz not null default now()
);
insert into household_settings (id) values (true) on conflict (id) do nothing;

alter table household_settings enable row level security;
drop policy if exists "authenticated read household_settings" on household_settings;
drop policy if exists "authenticated write household_settings" on household_settings;
create policy "authenticated read household_settings" on household_settings for select to authenticated using (true);
create policy "authenticated write household_settings" on household_settings for all to authenticated using (true) with check (true);
