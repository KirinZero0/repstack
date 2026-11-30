import { BarChart, Card, StatCard, StatusPill, rp } from "@/components/charts";
import DownloadButton from "@/components/DownloadButton";
import { dayKeyInTimezone } from "@/lib/date";
import { loadTransactions, monthsIn, rangeBounds, type DateRange } from "@/lib/financeExport";
import { financeSources, hasFinanceItems, type FinanceItems } from "@/lib/financeFilters";
import type { TenantDb } from "@/lib/prisma";
import { monthKey, monthLabel } from "@/lib/stats";

const dateLabel = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const shortDate = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const compactAmount = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const downloadStyle = "rounded-md border border-neutral-600 px-4 py-2 text-sm text-white hover:bg-neutral-800";
const dayMs = 86_400_000;

function paymentTrend(paid: { when: Date; amount: number }[], range: DateRange, timezone: string) {
  const first = Date.parse(range.from);
  const last = Date.parse(range.to);
  const days = (last - first) / dayMs + 1;
  const step = days <= 7 ? 1 : 7;
  const grain = days <= 7 ? "day" : days <= 45 ? "week" : days <= 730 ? "month" : "year";

  const buckets = new Map<string, number>();
  if (grain === "day" || grain === "week") {
    for (let date = first; date <= last; date += step * dayMs) buckets.set(new Date(date).toISOString().slice(0, 10), 0);
  } else if (grain === "month") {
    for (const key of monthsIn(range)) buckets.set(key, 0);
  } else {
    for (let year = Number(range.from.slice(0, 4)); year <= Number(range.to.slice(0, 4)); year++) buckets.set(String(year).padStart(4, "0"), 0);
  }

  for (const row of paid) {
    const day = dayKeyInTimezone(row.when, timezone);
    const elapsed = (Date.parse(day) - first) / dayMs;
    const key = grain === "year" ? day.slice(0, 4) : grain === "month" ? monthKey(row.when, timezone) : new Date(first + Math.floor(elapsed / step) * step * dayMs).toISOString().slice(0, 10);
    const total = buckets.get(key);
    if (total !== undefined && row.amount > 0) buckets.set(key, total + row.amount);
  }

  const data = Array.from(buckets, ([key, value]) => ({
    label: grain === "year" ? key : grain === "month" ? `${monthLabel(key)} ${key.slice(2, 4)}` : shortDate.format(new Date(`${key}T00:00:00Z`)),
    value,
  }));
  return { data, grain };
}

export default async function FilteredFinance({ db, gymId, slug, timezone, range, items, labels }: {
  db: TenantDb;
  gymId: string;
  slug: string;
  timezone: string;
  range: DateRange;
  items: FinanceItems;
  labels: string[];
}) {
  const selected = hasFinanceItems(items);
  const { start, end } = rangeBounds(range, timezone);
  end.setUTCMilliseconds(999);
  const [rows, refunds] = await Promise.all([
    loadTransactions(db, gymId, range, timezone, false, items),
    selected ? db.refund.aggregate({ where: { gymId, voidedAt: null, refundedAt: { gte: start, lte: end } }, _sum: { amount: true } }) : null,
  ]);
  const paid = rows.filter((row) => row.status === "PAID");
  const pending = rows.filter((row) => row.status === "PENDING");
  const refunded = selected ? Number(refunds?._sum.amount ?? 0) : -rows.filter((row) => row.status === "REFUNDED").reduce((sum, row) => sum + row.amount, 0);
  const received = paid.reduce((sum, row) => sum + row.amount, 0);
  const trend = paymentTrend(paid, range, timezone);
  const query = new URLSearchParams({ from: range.from, to: range.to });
  for (const source of financeSources) for (const id of items[source]) query.append(source, id);
  const exportBase = `/api/${slug}/finance/export?${query}`;
  const recent = rows.slice(-25).reverse();

  return (
    <div className="space-y-6">
      <p className="text-sm text-neutral-400">{dateLabel(range.from)} – {dateLabel(range.to)} · {selected ? labels.join(", ") : "All income sources"}</p>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatCard label={selected ? "Payments received" : "Net revenue"} value={rp(selected ? received : received - refunded)}
          sub={selected && paid.some((row) => row.amount < 0) ? "After linked field refunds" : undefined} />
        <StatCard label="Paid transactions" value={String(paid.filter((row) => row.amount > 0).length)} />
        <StatCard label="Awaiting payment" value={rp(pending.reduce((sum, row) => sum + row.amount, 0))} sub={`${pending.length} in this timeframe`} />
        <StatCard label={selected ? "Unlinked refunds" : "Recorded refunds"} value={rp(refunded)} sub={selected ? "Gym-wide, shown separately" : undefined} />
      </div>
      <Card title="Excel export">
        <div className="flex flex-wrap gap-2">
          <DownloadButton href={`${exportBase}&report=transactions&status=all`} fallbackName="finance-transactions.xlsx" className={downloadStyle}>Download transactions</DownloadButton>
          <DownloadButton href={`${exportBase}&report=monthly`} fallbackName="finance-monthly.xlsx" className={downloadStyle}>Download monthly summary</DownloadButton>
        </div>
      </Card>
      <Card title={`Payments received by ${trend.grain} (before refunds)`}>
        <div className="overflow-x-auto"><div style={{ minWidth: trend.data.length * 48 }}><BarChart data={trend.data} format={(amount) => `Rp ${compactAmount.format(amount)}`} /></div></div>
      </Card>
      <Card title="Matching transactions">
        {rows.length > 25 && <p className="mb-3 text-xs text-neutral-400">Latest 25 of {rows.length}. The Excel export includes all matches.</p>}
        {recent.length === 0 ? <p className="text-sm text-neutral-400">No transactions match these filters.</p> : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-neutral-400"><tr>{["Date", "Member / guest", "Item", "Amount", "Method", "Status"].map((label) => <th scope="col" key={label} className="whitespace-nowrap pb-2 pr-4 font-normal">{label}</th>)}</tr></thead>
              <tbody>{recent.map((row) => (
                <tr key={row.id} className="border-t border-neutral-800">
                  <td className="whitespace-nowrap py-2 pr-4">{dayKeyInTimezone(row.when, timezone)}</td>
                  <td className="py-2 pr-4">{row.member}</td>
                  <td className="py-2 pr-4">{row.item}</td>
                  <td className="whitespace-nowrap py-2 pr-4">{rp(row.amount)}</td>
                  <td className="py-2 pr-4">{row.method}</td>
                  <td className="py-2"><StatusPill status={row.status} /></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
