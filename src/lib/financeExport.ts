import type { PaymentProvider, PaymentStatus } from "@prisma/client";
import type { TenantDb } from "./prisma";
import { dayKeyInTimezone, zonedTimeToUtc } from "./date";
import { monthKey, monthLabel } from "./stats";
import type { SheetCell, SheetColumn } from "./xlsx";
import { REFUND_CATEGORY_LABEL, REFUND_METHOD_LABEL } from "./refunds";
import { PAYMENT_METHOD_LABEL, type PaymentMethod } from "./paymentMethod";
import { emptyFinanceItems, hasFinanceItems, type FinanceItems } from "./financeFilters";

export interface DateRange {
  /** YYYY-MM-DD, inclusive, in the gym's timezone. */
  from: string;
  to: string;
}

/** First day of the current month to today, in the gym's timezone: what an owner most often wants to hand to their bookkeeper. */
export function defaultTransactionsRange(timezone: string, now = new Date()): DateRange {
  const today = dayKeyInTimezone(now, timezone);
  return { from: `${today.slice(0, 7)}-01`, to: today };
}

/** The last twelve months including this one. */
export function defaultMonthlyRange(timezone: string, now = new Date()): DateRange {
  const today = dayKeyInTimezone(now, timezone);
  const [y, m] = today.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1 - 11, 1));
  return { from: `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, "0")}-01`, to: today };
}

/** The instants that bound the range: the start of `from` and the end of `to`, both as the gym's wall clock. */
export function rangeBounds(range: DateRange, timezone: string): { start: Date; end: Date } {
  return { start: zonedTimeToUtc(`${range.from}T00:00`, timezone), end: zonedTimeToUtc(`${range.to}T23:59:59`, timezone) };
}

const ONLINE: Record<PaymentProvider, string> = { CASH: "", XENDIT: "Online (Xendit)", MIDTRANS: "Online (Midtrans)" };

/** Cash / Transfer / QRIS as staff recorded it, the gateway for an online payment, or a note for older desk rows. */
function txnMethod(method: PaymentMethod | null, provider: PaymentProvider): string {
  if (method) return PAYMENT_METHOD_LABEL[method];
  return ONLINE[provider] || "At desk (not recorded)";
}

/** A voided desk payment is stored as FAILED, which reads wrong on a report; online FAILED really did fail. */
function statusLabel(status: PaymentStatus, provider: PaymentProvider): string {
  return status === "FAILED" && provider === "CASH" ? "VOIDED" : status;
}

export const TRANSACTION_COLUMNS: SheetColumn[] = [
  { header: "Date", kind: "date" },
  { header: "Type" },
  { header: "Member" },
  { header: "Item" },
  { header: "Amount", kind: "money" },
  { header: "Currency" },
  { header: "Status" },
  { header: "Method" },
  { header: "Recorded by" },
  { header: "Note" },
  { header: "Invoice ID" },
  { header: "Payment ID" },
];

/** Column positions the totals refer to. */
export const TX = { type: 1, amount: 4, status: 6 } as const;

interface Txn {
  when: Date;
  type: "Membership" | "Class" | "Day pass" | "Field" | "Refund";
  member: string;
  item: string;
  amount: number;
  currency: string;
  status: string;
  method: string;
  recordedBy: string;
  note: string;
  invoiceId: string;
  id: string;
}

/**
 * Every membership and class payment whose relevant date falls in the range: the paid date for
 * paid ones, the created date for the rest (an unpaid invoice "happened" when it was issued).
 * `onlyPaid` drops everything that isn't money in the bank.
 */
export async function loadTransactions(db: TenantDb, gymId: string, range: DateRange, timezone: string, onlyPaid: boolean, items = emptyFinanceItems): Promise<Txn[]> {
  const { start, end } = rangeBounds(range, timezone);
  end.setUTCMilliseconds(999);
  const dates = { gte: start, lte: end };
  const selected = hasFinanceItems(items);
  const guestSources = [
    ...(items.class.length ? [{ session: { classId: { in: items.class } } }] : []),
    ...(items.dayPass.length ? [{ sessionId: null, dayPassPlanId: { in: items.dayPass } }] : []),
  ];
  const inRange = onlyPaid
    ? { status: "PAID" as const, paidAt: dates }
    : {
        OR: [
          { status: "PAID" as const, paidAt: dates },
          { status: { not: "PAID" as const }, createdAt: dates },
        ],
      };

  const [memberships, classes, dayPasses, fieldBookings, refunds] = await Promise.all([
    (!selected || items.plan.length > 0) ? db.payment.findMany({
      where: { gymId, ...inRange, ...(selected ? { planId: { in: items.plan } } : {}) },
      include: { member: { select: { fullName: true } }, plan: { select: { name: true } }, recordedBy: { select: { name: true } } },
    }) : [],
    (!selected || items.class.length > 0) ? db.classPayment.findMany({
      where: { gymId, ...inRange, ...(selected ? { registration: { session: { classId: { in: items.class } } } } : {}) },
      include: {
        registration: { include: { member: { select: { fullName: true } }, session: { include: { class: { select: { name: true } } } } } },
        recordedBy: { select: { name: true } },
      },
    }) : [],
    // Guest tickets (day passes, paid class spots) count once staff approve them, i.e. confirm the
    // payment; there are no unpaid or failed ones to list.
    (!selected || guestSources.length > 0) ? db.guestPass.findMany({
      where: { gymId, status: { in: ["APPROVED", "ATTENDED"] }, amount: { gt: 0 }, reviewedAt: dates, ...(selected ? { OR: guestSources } : {}) },
      include: { dayPassPlan: { select: { name: true } }, session: { include: { class: { select: { name: true } } } }, reviewedBy: { select: { name: true } } },
    }) : [],
    // Field money is each payment entry (approval, extra collected later, refunds as negatives) on a booking that is
    // still held, on its own date. Staff blocks and cancelled bookings aren't revenue.
    (!selected || items.field.length > 0) ? db.fieldBookingPayment.findMany({
      where: {
        gymId, createdAt: dates,
        booking: { status: { in: ["APPROVED", "ATTENDED", "NO_SHOW"] }, isBlock: false, ...(selected ? { fieldId: { in: items.field } } : {}) },
      },
      include: { booking: { include: { field: { select: { name: true } } } }, recordedBy: { select: { name: true } } },
    }) : [],
    // Refunds the owner recorded: money out, on the day it went back. A voided one is only listed when asking for everything.
    selected ? [] : db.refund.findMany({ where: { gymId, refundedAt: dates, ...(onlyPaid ? { voidedAt: null } : {}) }, include: { recordedBy: { select: { name: true } } } }),
  ]);

  const rows: Txn[] = [
    ...memberships.map((p) => ({
      when: p.paidAt ?? p.createdAt,
      type: "Membership" as const,
      member: p.member.fullName,
      item: p.plan.name,
      amount: Number(p.amount),
      currency: p.currency,
      status: statusLabel(p.status, p.provider),
      method: txnMethod(p.method, p.provider),
      recordedBy: p.recordedBy?.name ?? "",
      note: p.note ?? "",
      invoiceId: p.externalInvoiceId ?? "",
      id: p.id,
    })),
    ...classes.map((p) => ({
      when: p.paidAt ?? p.createdAt,
      type: "Class" as const,
      member: p.registration.member.fullName,
      item: `${p.registration.session.class.name} (${dayKeyInTimezone(p.registration.session.startsAt, timezone)})`,
      amount: Number(p.amount),
      currency: p.currency,
      status: statusLabel(p.status, p.provider),
      method: txnMethod(p.method, p.provider),
      recordedBy: p.recordedBy?.name ?? "",
      note: p.note ?? "",
      invoiceId: p.externalInvoiceId ?? "",
      id: p.id,
    })),
    ...dayPasses.map((p) => ({
      when: p.reviewedAt ?? p.createdAt,
      type: p.session ? ("Class" as const) : ("Day pass" as const),
      member: `${p.fullName} (guest)`,
      item: p.session
        ? `${p.session.class.name} (${dayKeyInTimezone(p.session.startsAt, timezone)})`
        : `${p.dayPassPlan?.name ?? "Day pass"}${p.visitDate ? ` (${p.visitDate})` : ""}`,
      amount: Number(p.amount ?? 0),
      currency: "IDR",
      status: "PAID",
      method: txnMethod(p.method, "CASH"),
      recordedBy: p.reviewedBy?.name ?? "",
      note: "",
      invoiceId: "",
      id: p.id,
    })),
    ...fieldBookings.map((p) => ({
      when: p.createdAt,
      type: "Field" as const,
      member: `${p.booking.fullName} (guest)`,
      item: `${p.booking.field.name} (${dayKeyInTimezone(p.booking.startsAt, timezone)})`,
      amount: Number(p.amount),
      currency: "IDR",
      status: "PAID",
      method: txnMethod(p.method, "CASH"),
      recordedBy: p.recordedBy?.name ?? "",
      note: p.kind === "COLLECTION" ? "Extra collected" : p.kind === "REFUND" ? "Refund" : p.note ?? "",
      invoiceId: "",
      id: p.id,
    })),
    ...refunds.map((r) => ({
      when: r.refundedAt,
      type: "Refund" as const,
      member: r.recipientName,
      item: REFUND_CATEGORY_LABEL[r.category],
      amount: -Number(r.amount),
      currency: r.currency,
      status: r.voidedAt ? "VOIDED" : "REFUNDED",
      method: REFUND_METHOD_LABEL[r.method],
      recordedBy: r.recordedBy?.name ?? "",
      note: [r.reason, r.note].filter(Boolean).join(" · "),
      invoiceId: "",
      id: r.id,
    })),
  ];
  return rows.sort((a, b) => a.when.getTime() - b.when.getTime());
}

/** One row per payment or refund, oldest first, in TRANSACTION_COLUMNS order. */
export async function transactionsReport(db: TenantDb, gymId: string, range: DateRange, timezone: string, onlyPaid: boolean, items?: FinanceItems): Promise<SheetCell[][]> {
  const rows = await loadTransactions(db, gymId, range, timezone, onlyPaid, items);
  return rows.map((r) => [
    dayKeyInTimezone(r.when, timezone),
    r.type,
    r.member,
    r.item,
    r.amount,
    r.currency,
    r.status,
    r.method,
    r.recordedBy,
    r.note,
    r.invoiceId,
    r.id,
  ]);
}

export const MONTHLY_COLUMNS: SheetColumn[] = [
  { header: "Month" },
  { header: "Membership revenue", kind: "money" },
  { header: "Class revenue", kind: "money" },
  { header: "Day pass revenue", kind: "money" },
  { header: "Field revenue", kind: "money" },
  { header: "Refunds", kind: "money" },
  { header: "Total revenue", kind: "money" },
  { header: "Paid payments", kind: "count" },
  { header: "At desk (cash, transfer, QRIS)", kind: "money" },
  { header: "Online", kind: "money" },
  { header: "Voided", kind: "count" },
];

/** Month keys (YYYY-MM) from the month of `from` to the month of `to`, inclusive. */
export function monthsIn(range: DateRange): string[] {
  const [fy, fm] = range.from.split("-").map(Number);
  const [ty, tm] = range.to.split("-").map(Number);
  const keys: string[] = [];
  for (let y = fy, m = fm; y < ty || (y === ty && m <= tm); m++) {
    if (m > 12) {
      m = 1;
      y++;
      if (y > ty || (y === ty && m > tm)) break;
    }
    keys.push(`${y}-${String(m).padStart(2, "0")}`);
  }
  return keys;
}

/**
 * One row per month: what came in, split by membership vs class and by how it was paid. Paid money only, plus a count
 * of voided entries. Refunds the owner recorded are their own (negative) column, and Total revenue is net of them.
 */
export async function monthlyReport(db: TenantDb, gymId: string, range: DateRange, timezone: string, items?: FinanceItems): Promise<SheetCell[][]> {
  const rows = await loadTransactions(db, gymId, range, timezone, false, items);
  type Bucket = { membership: number; classes: number; dayPasses: number; fields: number; refunds: number; count: number; cash: number; online: number; voided: number };
  const buckets = new Map<string, Bucket>(monthsIn(range).map((k) => [k, { membership: 0, classes: 0, dayPasses: 0, fields: 0, refunds: 0, count: 0, cash: 0, online: 0, voided: 0 }]));
  for (const r of rows) {
    const b = buckets.get(monthKey(r.when, timezone));
    if (!b) continue;
    if (r.status === "VOIDED") {
      b.voided++;
      continue;
    }
    if (r.type === "Refund") {
      b.refunds += r.amount;
      continue;
    }
    if (r.status !== "PAID") continue;
    b.count++;
    if (r.type === "Membership") b.membership += r.amount;
    else if (r.type === "Class") b.classes += r.amount;
    else if (r.type === "Field") b.fields += r.amount;
    else b.dayPasses += r.amount;
    if (r.method.startsWith("Online")) b.online += r.amount;
    else b.cash += r.amount;
  }
  return Array.from(buckets.entries()).map(([key, b]) => [
    `${monthLabel(key)} ${key.slice(0, 4)}`,
    b.membership,
    b.classes,
    b.dayPasses,
    b.fields,
    b.refunds,
    b.membership + b.classes + b.dayPasses + b.fields + b.refunds,
    b.count,
    b.cash,
    b.online,
    b.voided,
  ]);
}
