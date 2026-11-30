import { z } from "zod";

export const financePeriods = ["month", "last", "quarter", "custom"] as const;
export type FinancePeriod = (typeof financePeriods)[number];

export const financeItemsSchema = z.object({
  planIds: z.array(z.uuid()),
  classIds: z.array(z.uuid()),
});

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
