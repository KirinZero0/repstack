"use client";

import { useState } from "react";
import type { FinanceItems, FinancePeriod, FinanceSource } from "@/lib/financeFilters";
import type { DateRange } from "@/lib/financeExport";

type Option = { id: string; name: string; isActive: boolean };
const sourceTitles: Record<FinanceSource, string> = { plan: "Membership plans", class: "Classes", dayPass: "Day passes", field: "Fields" };
const input = "min-h-10 rounded-md border border-neutral-700 bg-neutral-950 px-3 py-2 text-sm text-white";

export default function FinanceFilters({ href, period, range, items, sources, error }: {
  href: string;
  period: FinancePeriod;
  range: DateRange;
  items: FinanceItems;
  sources: { source: FinanceSource; options: Option[] }[];
  error?: string;
}) {
  const [timeframe, setTimeframe] = useState(period);
  const [selected, setSelected] = useState(() => sources.flatMap(({ source, options }) =>
    options.filter((item) => items[source].includes(item.id)).map((item) => `${source}:${item.id}`),
  ));

  function toggle(id: string) {
    setSelected((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id]);
  }

  return (
    <form action={href} className="mb-6 rounded-xl border border-neutral-800 bg-neutral-900 p-5" aria-label="Finance filters">
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid min-w-36 flex-1 gap-1 text-xs text-neutral-400 sm:flex-none">
          Timeframe
          <select name="period" className={input} value={timeframe} onChange={(event) => setTimeframe(event.target.value as FinancePeriod)}>
            <option value="month">This month</option>
            <option value="last">Last month</option>
            <option value="quarter">Last 90 days</option>
            <option value="custom">Custom dates</option>
          </select>
        </label>
        <div className="grid min-w-44 flex-1 gap-1 text-xs text-neutral-400 sm:flex-none">
          <span id="finance-items-label">Income sources</span>
          <details className="relative" onKeyDown={(event) => {
            if (event.key === "Escape" && event.currentTarget.open) {
              event.currentTarget.open = false;
              event.currentTarget.querySelector("summary")?.focus();
            }
          }}>
            <summary className={`cursor-pointer ${input}`} aria-labelledby="finance-items-label finance-items-value">
              <span id="finance-items-value">{selected.length ? `${selected.length} selected` : "All income sources"}</span>
            </summary>
            <div className="absolute left-0 top-full z-20 mt-1 grid max-h-72 w-max min-w-full max-w-[min(17rem,calc(100vw-4rem))] gap-3 overflow-y-auto rounded-lg border border-neutral-700 bg-neutral-950 p-3 shadow-lg">
              {sources.map(({ source, options }) => (
                <fieldset key={source}>
                  <legend className="mb-1 font-medium text-neutral-400">{sourceTitles[source]}</legend>
                  {options.map(({ id, name, isActive }) => {
                    const key = `${source}:${id}`;
                    return (
                      <label key={key} className="flex cursor-pointer items-center gap-2 py-2 text-sm text-white">
                        <input type="checkbox" name={source} value={id} checked={selected.includes(key)} onChange={() => toggle(key)} />
                        <span>{name}{!isActive && <span className="text-neutral-400"> (inactive)</span>}</span>
                      </label>
                    );
                  })}
                  {options.length === 0 && <p className="py-1">None available</p>}
                </fieldset>
              ))}
            </div>
          </details>
        </div>
        {timeframe === "custom" && (
          <>
            <label className="grid min-w-36 flex-1 gap-1 text-xs text-neutral-400 sm:flex-none">From<input className={input} name="from" type="date" defaultValue={range.from} required /></label>
            <label className="grid min-w-36 flex-1 gap-1 text-xs text-neutral-400 sm:flex-none">To<input className={input} name="to" type="date" defaultValue={range.to} required /></label>
          </>
        )}
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => window.location.assign(href)} className="rounded-md px-3 py-2 text-sm text-neutral-400 hover:text-white">Reset</button>
          <button type="submit" className="min-h-10 rounded-md bg-white px-4 py-2 text-sm font-medium text-neutral-950 hover:bg-neutral-200">Apply filters</button>
        </div>
      </div>
      {error && <p role="alert" className="mt-3 text-sm text-red-400">{error}</p>}
    </form>
  );
}
