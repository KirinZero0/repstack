import { redirect } from "next/navigation";
import { requireTenantSession, SessionError } from "@/lib/session";
import { getGymFinance } from "@/lib/stats";
import { BarChart, Card, HBars, StatCard, StatusPill, rp } from "@/components/charts";
import GymNav from "@/components/GymNav";
import { defaultMonthlyRange, defaultTransactionsRange } from "@/lib/financeExport";
import FinanceExportCard from "./FinanceExportCard";
import RefundsCard from "./RefundsCard";
import { dayKeyInTimezone } from "@/lib/date";
import { REFUND_CATEGORY_LABEL, REFUND_METHOD_LABEL } from "@/lib/refunds";
import { emptyFinanceItems, financeDatePresets, financeDateSchema, financePeriods, financeSources, readFinanceItems } from "@/lib/financeFilters";
import FinanceFilters from "./FinanceFilters";
import FilteredFinance from "./FilteredFinance";

export const dynamic = "force-dynamic";

type Query = Record<string, string | string[] | undefined>;
const values = (value: Query[string]) => Array.isArray(value) ? value : value ? [value] : [];

export default async function FinancePage({ params, searchParams }: { params: { slug: string }; searchParams: Query }) {
  let session, gym, db;
  try {
    ({ session, gym, db } = await requireTenantSession(params.slug));
  } catch (err) {
    if (err instanceof SessionError) redirect(`/${params.slug}/login`);
    throw err;
  }

  if (session.role !== "OWNER") {
    return (
      <main className="flex min-h-screen items-center justify-center bg-neutral-950 px-4 text-white">
        <p className="text-red-400">403 — Only the gym owner can view financials.</p>
      </main>
    );
  }

  const thisMonth = defaultTransactionsRange(gym.timezone);
  const lastYear = defaultMonthlyRange(gym.timezone);
  const presets = financeDatePresets(thisMonth.to);
  const requested = values(searchParams.period)[0];
  const period = financePeriods.find((value) => value === requested) ?? "month";
  const selection = readFinanceItems((source) => values(searchParams[source]));
  const items = selection.success ? selection.data : emptyFinanceItems;
  const from = financeDateSchema.safeParse(searchParams.from);
  const to = financeDateSchema.safeParse(searchParams.to);
  const customRange = from.success && to.success && from.data <= to.data ? { from: from.data, to: to.data } : null;
  const range = period === "custom" ? customRange ?? presets.month : presets[period];
  const [plans, classes, dayPassPlans, fields] = await Promise.all([
    db.membershipPlan.findMany({ where: { gymId: gym.id }, select: { id: true, name: true, isActive: true }, orderBy: { name: "asc" } }),
    db.gymClass.findMany({ where: { gymId: gym.id }, select: { id: true, name: true, isActive: true }, orderBy: { name: "asc" } }),
    db.dayPassPlan.findMany({ where: { gymId: gym.id }, select: { id: true, name: true, isActive: true }, orderBy: { name: "asc" } }),
    db.field.findMany({ where: { gymId: gym.id }, select: { id: true, name: true, isActive: true }, orderBy: { name: "asc" } }),
  ]);
  const options = { plan: plans, class: classes, dayPass: dayPassPlans, field: fields };
  const sources = financeSources.map((source) => ({ source, options: options[source] }));
  const labels = financeSources.flatMap((source) => options[source].filter((item) => items[source].includes(item.id)).map((item) => item.name));
  let error: string | undefined;
  if (!selection.success || sources.some(({ source, options }) => {
    const available = new Set(options.map((item) => item.id));
    return items[source].some((id) => !available.has(id));
  })) {
    error = "Choose income sources from this gym.";
  } else if (period === "custom" && !customRange) {
    error = "Enter a valid date range. The start date must come first.";
  }
  const active = requested !== undefined && !error;
  const f = active ? null : await getGymFinance(db, gym.id, gym.timezone);
  const short = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
  const change = f?.changePct == null ? "no prior month" : `${f.changePct >= 0 ? "+" : ""}${f.changePct.toFixed(0)}% vs last month`;

  return (
    <main className="min-h-screen bg-neutral-950 px-6 py-10 text-white">
      <div className="mx-auto max-w-7xl">
        <div className="gym-head mb-8 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold">Financials</h1>
            <p className="text-sm text-neutral-400">{gym.name}</p>
          </div>
          <GymNav slug={params.slug} role={session.role} current="finance" features={gym.features} />
        </div>

        <FinanceFilters href={`/${gym.slug}/finance`} period={period} range={range} items={items} sources={sources} error={error} />

        {f === null ? (
          <FilteredFinance db={db} gymId={gym.id} slug={gym.slug} timezone={gym.timezone} range={range} items={items}
            labels={labels} />
        ) : <>
        <div className="mb-6 grid grid-cols-2 gap-4 lg:grid-cols-4">
          <StatCard
            label="Revenue this month"
            value={rp(f.thisMonth)}
            sub={[change, f.thisMonthClasses > 0 && `${rp(f.thisMonthClasses)} from classes`, f.thisMonthDayPasses > 0 && `${rp(f.thisMonthDayPasses)} from day passes`, f.thisMonthFields > 0 && `${rp(f.thisMonthFields)} from fields`, f.thisMonthRefunds > 0 && `after ${rp(f.thisMonthRefunds)} refunded`].filter(Boolean).join(" · ")}
            tone={f.changePct === null ? undefined : f.changePct >= 0 ? "good" : "bad"}
          />
          <StatCard label="Last month" value={rp(f.lastMonth)} />
          <StatCard label="Last 12 months" value={rp(f.yearTotal)} />
          <StatCard
            label="Awaiting payment"
            value={rp(f.pendingAmount)}
            sub={`${f.pendingCount} unpaid invoice${f.pendingCount === 1 ? "" : "s"}`}
            tone={f.pendingCount > 0 ? "bad" : undefined}
          />
        </div>

        <div className="mb-6">
          <FinanceExportCard slug={params.slug} monthStart={thisMonth.from} today={thisMonth.to} yearStart={lastYear.from} />
        </div>

        <div className="mb-6">
          <Card title="Revenue — last 12 months (after refunds)">
            <BarChart data={f.monthly} format={short} />
          </Card>
        </div>

        <div className="mb-6 grid gap-6 lg:grid-cols-2">
          <Card title="This month by plan or class">
            <HBars data={f.byPlan} format={rp} />
          </Card>
          <Card title="This month by how they paid">
            <HBars data={f.byMethod} format={rp} />
          </Card>
          <Card title="Payments by status (all time)">
            <div className="space-y-2">
              {f.statusCounts.map((s) => (
                <div key={s.status} className="flex items-center justify-between text-sm">
                  <StatusPill status={s.status} />
                  <span className="text-neutral-300">{s.count}</span>
                </div>
              ))}
              {f.statusCounts.length === 0 && <p className="text-sm text-neutral-500">No payments yet.</p>}
            </div>
          </Card>
        </div>

        <div className="mb-6">
          <Card title="Refunds">
            <RefundsCard
              slug={params.slug}
              today={dayKeyInTimezone(new Date(), gym.timezone)}
              refunds={f.refunds.map((r) => ({
                id: r.id,
                date: dayKeyInTimezone(r.date, gym.timezone),
                recipientName: r.recipientName,
                reason: r.reason,
                categoryLabel: REFUND_CATEGORY_LABEL[r.category],
                methodLabel: REFUND_METHOD_LABEL[r.method],
                amount: r.amount,
                note: r.note,
                recordedBy: r.recordedBy,
                voided: r.voidedAt ? { on: dayKeyInTimezone(r.voidedAt, gym.timezone), by: r.voidedBy } : null,
              }))}
            />
          </Card>
        </div>

        <Card title="Recent payments">
          <table className="w-full text-left text-sm">
            <thead className="text-neutral-500">
              <tr>
                <th className="pb-2 font-normal">Date</th>
                <th className="pb-2 font-normal">Member</th>
                <th className="pb-2 font-normal">Plan / class</th>
                <th className="pb-2 font-normal">Amount</th>
                <th className="pb-2 font-normal">Paid by</th>
                <th className="pb-2 font-normal">Status</th>
              </tr>
            </thead>
            <tbody>
              {f.recent.map((p) => (
                <tr key={p.id} className="border-t border-neutral-800">
                  <td className="py-2 text-neutral-400">{p.date.toLocaleDateString("id-ID", { timeZone: gym.timezone })}</td>
                  <td className="py-2">{p.member}</td>
                  <td className="py-2 text-neutral-400">{p.plan}</td>
                  <td className="py-2">{rp(p.amount)}</td>
                  <td className="py-2 text-neutral-400">{p.method}</td>
                  <td className="py-2"><StatusPill status={p.status} /></td>
                </tr>
              ))}
              {f.recent.length === 0 && (
                <tr><td colSpan={6} className="py-6 text-center text-neutral-500">No payments yet.</td></tr>
              )}
            </tbody>
          </table>
        </Card>
        </>}
      </div>
    </main>
  );
}
