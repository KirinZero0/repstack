import { z } from "zod";

export const financePeriods = ["month", "last", "quarter", "custom"] as const;
export type FinancePeriod = (typeof financePeriods)[number];

export const financeSources = ["plan", "class", "dayPass", "field"] as const;
export type FinanceSource = (typeof financeSources)[number];

const financeItemsSchema = z.object({
  plan: z.array(z.uuid()),
  class: z.array(z.uuid()),
  dayPass: z.array(z.uuid()),
  field: z.array(z.uuid()),
});
export type FinanceItems = z.infer<typeof financeItemsSchema>;
export const emptyFinanceItems: FinanceItems = { plan: [], class: [], dayPass: [], field: [] };

export function readFinanceItems(read: (source: FinanceSource) => string[]) {
  return financeItemsSchema.safeParse(Object.fromEntries(financeSources.map((source) => [source, read(source)])));
}

export function hasFinanceItems(items: FinanceItems) {
  return financeSources.some((source) => items[source].length > 0);
}

export const financeDateSchema = z.iso.date();

export function financeDatePresets(today: string) {
  const [year, month, day] = today.split("-").map(Number);
  const dateKey = (date: Date) => date.toISOString().slice(0, 10);
  return {
    month: { from: `${today.slice(0, 7)}-01`, to: today },
    last: { from: dateKey(new Date(Date.UTC(year, month - 2, 1))), to: dateKey(new Date(Date.UTC(year, month - 1, 0))) },
    quarter: { from: dateKey(new Date(Date.UTC(year, month - 1, day - 89))), to: today },
  };
}
