import { test, expect, type APIRequestContext } from "@playwright/test";
import bcrypt from "bcryptjs";
import { prisma, readExportSheet, staffLoginUI } from "./helpers";
import { encrypt, hmacLookup } from "../src/lib/crypto";
import { dayKeyInTimezone } from "../src/lib/date";
import { defaultMonthlyRange, defaultTransactionsRange, rangeBounds } from "../src/lib/financeExport";

const DAY = 24 * 60 * 60 * 1000;
const TZ = "Asia/Jakarta";
let seq = 0;
const uniq = (tag: string) => `${tag}-${Date.now()}-${seq++}`;

async function makeGym() {
  const tag = uniq("fin");
  const saasPlan = await prisma.saasPlan.create({
    data: { name: `Plan ${tag}`, price: 1, billingInterval: "monthly", maxMembers: 100, maxStaff: 5, maxWhatsappPerMonth: 1000 },
  });
  const gym = await prisma.gym.create({
    data: { name: `Gym ${tag}`, slug: tag, saasPlanId: saasPlan.id, timezone: TZ, subscriptionStatus: "ACTIVE", nextBillingDate: new Date(Date.now() + 30 * DAY) },
  });
  const owner = { email: `owner-${tag}@test.local`, password: "owner-pass-123" };
  const staff = { email: `staff-${tag}@test.local`, password: "staff-pass-123" };
  const ownerRow = await prisma.staffUser.create({ data: { gymId: gym.id, name: "Owner Ani", email: owner.email, passwordHash: await bcrypt.hash(owner.password, 10), role: "OWNER" } });
  await prisma.staffUser.create({ data: { gymId: gym.id, name: "Staffer", email: staff.email, passwordHash: await bcrypt.hash(staff.password, 10), role: "STAFF" } });
  const plan = await prisma.membershipPlan.create({ data: { gymId: gym.id, name: "Monthly", durationDays: 30, price: 250000 } });
  const phone = `0812${Date.now().toString().slice(-8)}`;
  const member = await prisma.member.create({
    data: {
      gymId: gym.id,
      planId: plan.id,
      fullName: "Sari, Dewi",
      email: `${tag}@test.local`,
      phoneWhatsapp: encrypt(phone),
      phoneWhatsappLookup: hmacLookup(phone),
      status: "ACTIVE",
      membershipExpiry: new Date(Date.now() + 10 * DAY),
    },
  });
  return { gym, owner, ownerRow, staff, plan, member, slug: tag };
}

async function login(request: APIRequestContext, baseURL: string, slug: string, who: { email: string; password: string }) {
  const res = await request.post(`${baseURL}/api/${slug}/login`, { data: who });
  expect(res.ok(), `login ${who.email}`).toBeTruthy();
}

/** Fetches a report and returns its table (header first), the totals under it and the lines above it. */
async function fetchSheet(request: APIRequestContext, baseURL: string, slug: string, query: string) {
  const res = await request.get(`${baseURL}/api/${slug}/finance/export${query}`);
  expect(res.status(), res.status() === 200 ? "" : await res.text()).toBe(200);
  expect(res.headers()["content-type"]).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  return { ...(await readExportSheet(await res.body())), disposition: res.headers()["content-disposition"] ?? "" };
}

test("default ranges and bounds follow the gym's timezone", async () => {
  // 2026-03-01 00:30 Jakarta is still 2026-02-28 in UTC: the month must be March, not February.
  const now = new Date("2026-02-28T17:30:00Z");
  expect(defaultTransactionsRange(TZ, now)).toEqual({ from: "2026-03-01", to: "2026-03-01" });
  expect(defaultMonthlyRange(TZ, now)).toEqual({ from: "2025-04-01", to: "2026-03-01" });
  const { start, end } = rangeBounds({ from: "2026-03-01", to: "2026-03-01" }, TZ);
  expect(start.toISOString()).toBe("2026-02-28T17:00:00.000Z");
  expect(end.toISOString()).toBe("2026-03-01T16:59:59.000Z");
});

test("owner downloads transactions: paid only by default, everything on request, dated and labelled for a bookkeeper", async ({ request, baseURL, playwright }) => {
  const f = await makeGym();
  const now = new Date();
  const inRange = new Date(now.getTime() - 2 * DAY);
  const longAgo = new Date(now.getTime() - 400 * DAY);

  const cash = await prisma.payment.create({
    data: { gymId: f.gym.id, memberId: f.member.id, planId: f.plan.id, provider: "CASH", amount: 200000, status: "PAID", paidAt: inRange, note: "Front desk, discounted", recordedById: f.ownerRow.id },
  });
  const online = await prisma.payment.create({
    data: { gymId: f.gym.id, memberId: f.member.id, planId: f.plan.id, provider: "XENDIT", amount: 250000, status: "PAID", paidAt: now, externalInvoiceId: `inv_${uniq("x")}` },
  });
  const unpaid = await prisma.payment.create({
    data: { gymId: f.gym.id, memberId: f.member.id, planId: f.plan.id, provider: "XENDIT", amount: 250000, status: "PENDING", createdAt: inRange },
  });
  const voided = await prisma.payment.create({
    data: { gymId: f.gym.id, memberId: f.member.id, planId: f.plan.id, provider: "CASH", amount: 99000, status: "FAILED", createdAt: inRange, recordedById: f.ownerRow.id },
  });
  await prisma.payment.create({
    data: { gymId: f.gym.id, memberId: f.member.id, planId: f.plan.id, provider: "CASH", amount: 1, status: "PAID", paidAt: longAgo, createdAt: longAgo },
  });
  // A class booking paid at the desk sits beside memberships, labelled with the class and its date.
  const gymClass = await prisma.gymClass.create({ data: { gymId: f.gym.id, name: "Yoga", price: 50000, durationMinutes: 60 } });
  const sessionStart = new Date(now.getTime() + 3 * DAY);
  const session = await prisma.classSession.create({ data: { gymId: f.gym.id, classId: gymClass.id, startsAt: sessionStart } });
  const reg = await prisma.classRegistration.create({ data: { gymId: f.gym.id, sessionId: session.id, memberId: f.member.id, status: "CONFIRMED" } });
  const classPay = await prisma.classPayment.create({
    data: { gymId: f.gym.id, registrationId: reg.id, provider: "CASH", amount: 50000, status: "PAID", paidAt: inRange, recordedById: f.ownerRow.id },
  });

  await login(request, baseURL!, f.slug, f.owner);
  const from = dayKeyInTimezone(new Date(now.getTime() - 7 * DAY), TZ);
  const to = dayKeyInTimezone(now, TZ);

  const paid = await fetchSheet(request, baseURL!, f.slug, `?from=${from}&to=${to}`);
  expect(paid.disposition).toContain(`finance-transactions-${f.slug}-${from}-to-${to}.xlsx`);
  expect(paid.title).toBe(`${f.gym.name}: transactions`);
  expect(paid.info[1]).toBe("Paid payments and refunds only.");
  expect(paid.rows[0]).toEqual(["Date", "Type", "Member", "Item", "Amount", "Currency", "Status", "Method", "Recorded by", "Note", "Invoice ID", "Payment ID"]);
  const paidIds = paid.rows.slice(1).map((r) => r[11]);
  expect(new Set(paidIds)).toEqual(new Set([cash.id, classPay.id, online.id]));
  // Oldest first: the two-day-old entries before today's.
  expect(paidIds[2]).toBe(online.id);
  expect(paidIds).not.toContain(unpaid.id);
  expect(paidIds).not.toContain(voided.id);

  const cashRow = paid.rows.find((r) => r[11] === cash.id)!;
  expect(cashRow).toEqual([dayKeyInTimezone(inRange, TZ), "Membership", "Sari, Dewi", "Monthly", "200000", "IDR", "PAID", "At desk (not recorded)", "Owner Ani", "Front desk, discounted", "", cash.id]);
  const onlineRow = paid.rows.find((r) => r[11] === online.id)!;
  expect(onlineRow[7]).toBe("Online (Xendit)");
  expect(onlineRow[10]).toBe(online.externalInvoiceId);
  const classRow = paid.rows.find((r) => r[11] === classPay.id)!;
  expect(classRow[1]).toBe("Class");
  expect(classRow[3]).toBe(`Yoga (${dayKeyInTimezone(sessionStart, TZ)})`);
  expect(classRow[4]).toBe("50000");
  // Totals at the bottom: per type, then what actually came in.
  expect(paid.totals.map((r) => [r[0], r[4]])).toEqual([
    ["Memberships", "450000"],
    ["Classes", "50000"],
    ["Total received (after refunds)", "500000"],
  ]);

  // Everything: the unpaid invoice and the voided desk entry appear, labelled honestly.
  const all = await fetchSheet(request, baseURL!, f.slug, `?from=${from}&to=${to}&status=all`);
  const byId = Object.fromEntries(all.rows.slice(1).map((r) => [r[11], r]));
  expect(Object.keys(byId)).toHaveLength(5);
  expect(byId[unpaid.id][6]).toBe("PENDING");
  expect(byId[voided.id][6]).toBe("VOIDED");
  expect(byId[voided.id][4]).toBe("99000");
  // The unpaid and voided lines are listed but kept out of the total.
  expect(all.totals.find((r) => r[0].startsWith("Total received"))?.[4]).toBe("500000");
  expect(all.totals.find((r) => r[0].startsWith("Not counted"))?.[4]).toBe(String(250000 + 99000));

  // The default range is this month, so the 400-day-old payment never shows; a range that covers it does.
  const defaults = await fetchSheet(request, baseURL!, f.slug, "");
  expect(defaults.rows.slice(1).map((r) => r[4])).not.toContain("1");
  const wide = await fetchSheet(request, baseURL!, f.slug, `?from=${dayKeyInTimezone(longAgo, TZ)}&to=${to}`);
  expect(wide.rows.slice(1).map((r) => r[4])).toContain("1");

  // Bad input and the wrong people.
  expect((await request.get(`${baseURL}/api/${f.slug}/finance/export?from=2026-13-01`)).status()).toBe(400);
  expect((await request.get(`${baseURL}/api/${f.slug}/finance/export?from=2026-02-01&to=2026-01-01`)).status()).toBe(400);
  expect((await request.get(`${baseURL}/api/${f.slug}/finance/export?report=yearly`)).status()).toBe(400);

  const staffCtx = await playwright.request.newContext();
  await login(staffCtx, baseURL!, f.slug, f.staff);
  expect((await staffCtx.get(`${baseURL}/api/${f.slug}/finance/export`)).status()).toBe(403);
  await staffCtx.dispose();

  const other = await makeGym();
  const otherCtx = await playwright.request.newContext();
  await login(otherCtx, baseURL!, other.slug, other.owner);
  const cross = await otherCtx.get(`${baseURL}/api/${f.slug}/finance/export?from=${from}&to=${to}`);
  expect(cross.ok()).toBeFalsy();
  expect(await cross.text()).not.toContain(cash.id);
  await otherCtx.dispose();
});

test("the monthly summary has one row per month with revenue split by type and method", async ({ request, baseURL }) => {
  const f = await makeGym();
  const now = new Date();
  const thisKey = dayKeyInTimezone(now, TZ).slice(0, 7);
  // Pick a day safely inside the previous month, in Jakarta time.
  const [y, m] = thisKey.split("-").map(Number);
  const prevMonth = new Date(Date.UTC(y, m - 2, 15, 5));
  const prevKey = dayKeyInTimezone(prevMonth, TZ).slice(0, 7);

  await prisma.payment.createMany({
    data: [
      { gymId: f.gym.id, memberId: f.member.id, planId: f.plan.id, provider: "CASH", amount: 200000, status: "PAID", paidAt: now },
      { gymId: f.gym.id, memberId: f.member.id, planId: f.plan.id, provider: "XENDIT", amount: 250000, status: "PAID", paidAt: now },
      { gymId: f.gym.id, memberId: f.member.id, planId: f.plan.id, provider: "CASH", amount: 300000, status: "PAID", paidAt: prevMonth, createdAt: prevMonth },
      { gymId: f.gym.id, memberId: f.member.id, planId: f.plan.id, provider: "CASH", amount: 50000, status: "FAILED", createdAt: prevMonth },
      { gymId: f.gym.id, memberId: f.member.id, planId: f.plan.id, provider: "XENDIT", amount: 250000, status: "PENDING", createdAt: now },
    ],
  });
  const gymClass = await prisma.gymClass.create({ data: { gymId: f.gym.id, name: "Spin", price: 40000, durationMinutes: 45 } });
  const session = await prisma.classSession.create({ data: { gymId: f.gym.id, classId: gymClass.id, startsAt: now } });
  const reg = await prisma.classRegistration.create({ data: { gymId: f.gym.id, sessionId: session.id, memberId: f.member.id, status: "CONFIRMED" } });
  await prisma.classPayment.create({ data: { gymId: f.gym.id, registrationId: reg.id, provider: "MIDTRANS", amount: 40000, status: "PAID", paidAt: now } });

  // An approved day pass (staff confirmed the payment) counts, scanned or not; one still waiting for review doesn't.
  const dayPlan = await prisma.dayPassPlan.create({ data: { gymId: f.gym.id, name: "Single visit", price: 30000 } });
  const dp = (status: "ATTENDED" | "APPROVED", n: number) => ({
    gymId: f.gym.id, dayPassPlanId: dayPlan.id, visitDate: dayKeyInTimezone(now, TZ), fullName: `Guest ${n}`, phoneWhatsapp: "v1:x", phoneWhatsappLookup: `dp-${n}-${f.slug}`,
    status, amount: 30000, reviewedAt: now, attendedAt: status === "ATTENDED" ? now : null,
  });
  await prisma.guestPass.createMany({ data: [dp("ATTENDED", 1), dp("APPROVED", 2), { ...dp("APPROVED", 3), status: "PENDING_REVIEW" as const, reviewedAt: null }] });
  // A refund the owner recorded this month comes off the total, in its own column.
  await prisma.refund.create({ data: { gymId: f.gym.id, amount: 50000, recipientName: "Rina", reason: "No-show goodwill", category: "DAY_PASS", method: "CASH", refundedAt: now } });

  await login(request, baseURL!, f.slug, f.owner);
  const { rows, disposition } = await fetchSheet(request, baseURL!, f.slug, `?report=monthly&from=${prevKey}-01&to=${dayKeyInTimezone(now, TZ)}`);
  expect(disposition).toContain(`finance-monthly-${f.slug}-`);
  expect(rows[0]).toEqual(["Month", "Membership revenue", "Class revenue", "Day pass revenue", "Field revenue", "Refunds", "Total revenue", "Paid payments", "At desk (cash, transfer, QRIS)", "Online", "Voided"]);
  expect(rows).toHaveLength(3);
  // Previous month: one cash payment, one voided entry.
  expect(rows[1].slice(1)).toEqual(["300000", "0", "0", "0", "0", "300000", "1", "300000", "0", "1"]);
  // This month: cash + online membership and an online class, less the refund; the pending invoice isn't revenue.
  expect(rows[2].slice(1)).toEqual(["450000", "40000", "60000", "0", "-50000", "500000", "5", "260000", "290000", "0"]);
  // One bold Total line sums every column.
  const { totals } = await fetchSheet(request, baseURL!, f.slug, `?report=monthly&from=${prevKey}-01&to=${dayKeyInTimezone(now, TZ)}`);
  expect(totals).toEqual([["Total", "750000", "40000", "60000", "0", "-50000", "800000", "6", "560000", "290000", "1"]]);

  // The transactions export lists the refund as a negative line.
  const tx = await fetchSheet(request, baseURL!, f.slug, `?report=transactions&from=${dayKeyInTimezone(now, TZ)}&to=${dayKeyInTimezone(now, TZ)}`);
  const refundRow = tx.rows.find((r) => r[1] === "Refund");
  expect(refundRow?.slice(1, 8)).toEqual(["Refund", "Rina", "Day pass", "-50000", "IDR", "REFUNDED", "Cash"]);
  expect(refundRow?.[9]).toBe("No-show goodwill");
  expect(rows[2][0]).toMatch(/^[A-Z][a-z]{2} \d{4}$/);

  // The default monthly range is twelve months, all present even when empty.
  const year = await fetchSheet(request, baseURL!, f.slug, "?report=monthly");
  expect(year.rows).toHaveLength(13);
  expect(year.rows.slice(1, 11).every((r) => r[3] === "0")).toBeTruthy();
});

test("the dashboard's revenue this month is the same figure as Finance: day passes, classes and fields count, refunds come off", async ({ request, baseURL }) => {
  const f = await makeGym();
  const now = new Date();
  // No membership payments at all: only a day pass, a class and a refund. The dashboard used to say Rp 0 here.
  const dayPlan = await prisma.dayPassPlan.create({ data: { gymId: f.gym.id, name: "Single visit", price: 105000 } });
  await prisma.guestPass.create({
    data: { gymId: f.gym.id, dayPassPlanId: dayPlan.id, visitDate: dayKeyInTimezone(now, TZ), fullName: "Walk In", phoneWhatsapp: "v1:x", phoneWhatsappLookup: `dash-${f.slug}`, status: "APPROVED", amount: 105000, reviewedAt: now },
  });
  const gymClass = await prisma.gymClass.create({ data: { gymId: f.gym.id, name: "Spin", price: 40000, durationMinutes: 45 } });
  const session = await prisma.classSession.create({ data: { gymId: f.gym.id, classId: gymClass.id, startsAt: now } });
  const reg = await prisma.classRegistration.create({ data: { gymId: f.gym.id, sessionId: session.id, memberId: f.member.id, status: "CONFIRMED" } });
  await prisma.classPayment.create({ data: { gymId: f.gym.id, registrationId: reg.id, provider: "CASH", amount: 40000, status: "PAID", paidAt: now } });
  await prisma.refund.create({ data: { gymId: f.gym.id, amount: 15000, recipientName: "Walk In", reason: "Overcharged", category: "DAY_PASS", method: "CASH", refundedAt: now } });

  await login(request, baseURL!, f.slug, f.owner);
  const dashboard = await (await request.get(`${baseURL}/${f.slug}/dashboard`)).text();
  const finance = await (await request.get(`${baseURL}/${f.slug}/finance`)).text();
  expect(finance).toContain("Rp 130.000");
  expect(dashboard).toContain("Rp 130.000");
});

test("Finance filters day passes and fields together in the page and both Excel reports", async ({ page, baseURL }) => {
  const f = await makeGym();
  const now = new Date();
  const day = dayKeyInTimezone(now, TZ);
  const [dayPass, otherPass, court, otherCourt] = await Promise.all([
    prisma.dayPassPlan.create({ data: { gymId: f.gym.id, name: "Single visit", price: 30000 } }),
    prisma.dayPassPlan.create({ data: { gymId: f.gym.id, name: "Weekend pass", price: 50000 } }),
    prisma.field.create({ data: { gymId: f.gym.id, name: "Court A", pricePerHour: 120000 } }),
    prisma.field.create({ data: { gymId: f.gym.id, name: "Court B", pricePerHour: 180000 } }),
  ]);

  await prisma.guestPass.createMany({ data: [dayPass, otherPass].map((plan) => ({
    gymId: f.gym.id, dayPassPlanId: plan.id, fullName: `Guest ${plan.name}`,
    phoneWhatsapp: "v1:x", phoneWhatsappLookup: plan.id, status: "APPROVED", reviewedAt: now, amount: plan.price,
  })) });
  for (const field of [court, otherCourt]) {
    const booking = await prisma.fieldBooking.create({ data: {
      gymId: f.gym.id, fieldId: field.id, startsAt: now, endsAt: new Date(now.getTime() + 3600000),
      fullName: `Guest ${field.name}`, phoneWhatsapp: "v1:x", phoneWhatsappLookup: field.id, status: "APPROVED", amount: field.pricePerHour,
    } });
    await prisma.fieldBookingPayment.createMany({ data: [
      { gymId: f.gym.id, bookingId: booking.id, amount: field.pricePerHour, kind: "PAYMENT", createdAt: now },
      { gymId: f.gym.id, bookingId: booking.id, amount: -20000, kind: "REFUND", createdAt: now },
    ] });
  }
  await prisma.refund.create({ data: { gymId: f.gym.id, amount: 5000, recipientName: "Walk-in", reason: "Goodwill", category: "DAY_PASS", method: "CASH", refundedAt: now } });

  await login(page.request, baseURL!, f.slug, f.owner);
  await page.goto(`${baseURL}/${f.slug}/finance`);
  await page.getByText("All income sources", { exact: true }).click();
  await page.getByRole("checkbox", { name: "Single visit", exact: true }).check();
  await page.getByRole("checkbox", { name: "Court A", exact: true }).check();
  await expect(page.getByText("2 selected", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page.getByRole("heading", { name: "Matching transactions" })).toBeVisible();
  await expect(page.getByText("Rp 130.000", { exact: true })).toBeVisible();
  const transactions = page.getByRole("table");
  await expect(transactions.getByRole("row")).toHaveCount(4);
  await expect(transactions).toContainText("Single visit");
  await expect(transactions).toContainText("Court A");
  await expect(transactions).not.toContainText(/Weekend pass|Court B/);

  const query = `&from=${day}&to=${day}&dayPass=${dayPass.id}&field=${court.id}`;
  const { rows } = await fetchSheet(page.request, baseURL!, f.slug, `?report=transactions${query}`);
  expect(rows.slice(1).map((row) => [row[1], row[4]])).toEqual(expect.arrayContaining([["Day pass", "30000"], ["Field", "120000"], ["Field", "-20000"]]));
  expect(rows).toHaveLength(4);
  const monthly = await fetchSheet(page.request, baseURL!, f.slug, `?report=monthly${query}`);
  expect(monthly.rows[1].slice(1, 7)).toEqual(["0", "0", "30000", "100000", "0", "130000"]);
});

test("the Finance page offers the exports to the owner with this month pre-filled", async ({ page, baseURL }) => {
  const f = await makeGym();
  await staffLoginUI(page, baseURL!, f.slug, f.owner.email, f.owner.password);
  await page.waitForURL(`${baseURL}/${f.slug}/dashboard`);
  await page.goto(`${baseURL}/${f.slug}/finance`);

  const { from, to } = defaultTransactionsRange(TZ);
  await expect(page.getByLabel("From", { exact: true })).toHaveValue(from);
  await expect(page.getByLabel("To", { exact: true })).toHaveValue(to);
  await expect(page.getByRole("button", { name: "Download transactions" })).toBeEnabled();
  await page.getByLabel("Include").selectOption("all");

  // The buttons save a properly named .xlsx, not a file called "export".
  const [tx] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download transactions" }).click()]);
  expect(tx.suggestedFilename()).toBe(`finance-transactions-${f.slug}-${from}-to-${to}.xlsx`);
  
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download monthly summary" }).click()]);
  expect(download.suggestedFilename()).toMatch(new RegExp(`^finance-monthly-${f.slug}-.*\\.xlsx$`));
});

test("the owner records a refund on the Finance page, revenue drops by it, voiding keeps the record, and staff can't do either", async ({ page, request, baseURL }) => {
  const f = await makeGym();
  const now = new Date();
  await prisma.payment.create({ data: { gymId: f.gym.id, memberId: f.member.id, planId: f.plan.id, provider: "CASH", amount: 300000, status: "PAID", paidAt: now } });
  await staffLoginUI(page, baseURL!, f.slug, f.owner.email, f.owner.password);
  await page.waitForURL(`${baseURL}/${f.slug}/dashboard`);
  await page.goto(`${baseURL}/${f.slug}/finance`);

  await page.getByRole("button", { name: "Record a refund" }).click();
  await page.getByLabel("Refund amount").fill("75000");
  await page.getByLabel("Refunded to").fill("Budi Santoso");
  await page.getByLabel("Refund reason").fill("No-show, refunded as goodwill");
  await page.getByLabel("Refund for").selectOption("FIELD");
  await page.getByLabel("Refund method").selectOption("TRANSFER");
  await page.getByRole("button", { name: "Record refund" }).click();
  await expect(page.getByTestId("refund-row").filter({ hasText: "Budi Santoso" })).toContainText("75.000");

  const saved = await prisma.refund.findFirstOrThrow({ where: { gymId: f.gym.id } });
  expect(Number(saved.amount)).toBe(75000);
  expect(saved.category).toBe("FIELD");
  expect(saved.method).toBe("TRANSFER");
  // Revenue this month is net of it.
  await expect(page.getByText("Rp 225.000").first()).toBeVisible();

  // A future date and a bad amount are refused; voiding it puts revenue back but keeps the record.
  const post = (data: object) => page.request.post(`${baseURL}/api/${f.slug}/refunds`, { data: { amount: 1000, recipientName: "X Y", reason: "Test", category: "OTHER", method: "CASH", date: dayKeyInTimezone(now, TZ), ...data } });
  expect((await post({ date: dayKeyInTimezone(new Date(Date.now() + 3 * 24 * 3600 * 1000), TZ) })).status()).toBe(400);
  expect((await post({ amount: -5 })).status()).toBe(400);
  page.once("dialog", (d) => d.accept());
  await page.getByTestId("refund-row").filter({ hasText: "Budi Santoso" }).getByRole("button", { name: "Void" }).click();
  await expect(page.getByTestId("refund-row").filter({ hasText: "Budi Santoso" })).toHaveAttribute("data-voided", "true");
  await expect(page.getByTestId("refund-row").filter({ hasText: "Budi Santoso" })).toContainText("Voided");
  const voided = await prisma.refund.findUniqueOrThrow({ where: { id: saved.id } });
  expect(voided.voidedAt).not.toBeNull();
  expect(voided.voidedById).toBe(f.ownerRow.id);
  await expect(page.getByText("Rp 300.000").first()).toBeVisible();
  // Voiding twice is refused; the paid-only export leaves it out, the full one lists it as VOIDED.
  expect((await page.request.post(`${baseURL}/api/${f.slug}/refunds/${saved.id}`)).status()).toBe(409);
  const day = dayKeyInTimezone(now, TZ);
  const paidOnly = await fetchSheet(page.request, baseURL!, f.slug, `?report=transactions&from=${day}&to=${day}`);
  expect(paidOnly.rows.some((r) => r[1] === "Refund")).toBeFalsy();
  const all = await fetchSheet(page.request, baseURL!, f.slug, `?report=transactions&from=${day}&to=${day}&status=all`);
  expect(all.rows.find((r) => r[1] === "Refund")?.[6]).toBe("VOIDED");

  // Staff can't record or remove refunds, and another gym's owner can't remove this gym's.
  const keep = await prisma.refund.create({ data: { gymId: f.gym.id, amount: 1000, recipientName: "Keep", reason: "Stays", category: "OTHER", method: "CASH", refundedAt: now } });
  await login(request, baseURL!, f.slug, f.staff);
  expect((await request.post(`${baseURL}/api/${f.slug}/refunds`, { data: { amount: 1000, recipientName: "X Y", reason: "Test", category: "OTHER", method: "CASH", date: dayKeyInTimezone(now, TZ) } })).status()).toBe(403);
  expect((await request.post(`${baseURL}/api/${f.slug}/refunds/${keep.id}`)).status()).toBe(403);
  const other = await makeGym();
  await login(request, baseURL!, other.slug, other.owner);
  expect((await request.post(`${baseURL}/api/${other.slug}/refunds/${keep.id}`)).status()).toBe(404);
  expect((await prisma.refund.findUniqueOrThrow({ where: { id: keep.id } })).voidedAt).toBeNull();
});

test("dates on the back office are the gym's calendar day, not the server's: 07:10 in Bali on 4 Nov is 4 Nov", async ({ request, baseURL, browser }) => {
  const f = await makeGym();
  await prisma.gym.update({ where: { id: f.gym.id }, data: { timezone: "Asia/Makassar" } });
  // 07:10 WITA (UTC+8) on 4 Nov is still 3 Nov in UTC, where the server's clock runs.
  const at = new Date("2026-11-03T23:10:00Z");
  await prisma.payment.create({ data: { gymId: f.gym.id, memberId: f.member.id, planId: f.plan.id, provider: "CASH", amount: 250000, status: "PAID", createdAt: at, paidAt: at } });
  // Membership runs out at 07:30 WITA on 1 Dec: 30 Nov in UTC.
  await prisma.member.update({ where: { id: f.member.id }, data: { membershipExpiry: new Date("2026-11-30T23:30:00Z") } });
  await login(request, baseURL!, f.slug, f.owner);

  const finance = await (await request.get(`${baseURL}/${f.slug}/finance`)).text();
  expect(finance).toContain("4/11/2026");
  expect(finance).not.toContain("3/11/2026");

  const detail = await (await request.get(`${baseURL}/${f.slug}/members/${f.member.id}`)).text();
  expect(detail).toContain("4/11/2026");
  expect(detail).toContain("1/12/2026");
  expect(detail).not.toContain("30/11/2026");

  // The members list is drawn in the browser: one whose clock is UTC still shows the gym's day.
  const ctx = await browser.newContext({ timezoneId: "UTC" });
  await login(ctx.request, baseURL!, f.slug, f.owner);
  const page = await ctx.newPage();
  await page.goto(`${baseURL}/${f.slug}/members`);
  await expect(page.getByText("1/12/2026").first()).toBeVisible();
  await expect(page.getByText("30/11/2026")).toHaveCount(0);
  await ctx.close();
});

test("staff say how money came in (cash, transfer, QRIS) everywhere they record it, and Finance and the export show it", async ({ request, baseURL }) => {
  const f = await makeGym();
  await login(request, baseURL!, f.slug, f.owner);
  const pay = (data: object) => request.post(`${baseURL}/api/${f.slug}/members/${f.member.id}/payments`, { data: { planId: f.plan.id, ...data } });

  // A desk payment takes the method staff picked; one sent without (an older screen) is cash; nonsense is refused.
  const qris = await pay({ amount: 150000, method: "QRIS" });
  expect(qris.status()).toBe(201);
  expect((await prisma.payment.findUniqueOrThrow({ where: { id: (await qris.json()).paymentId } })).method).toBe("QRIS");
  await new Promise((r) => setTimeout(r, 10));
  const plain = await pay({ amount: 160000 });
  expect((await prisma.payment.findUniqueOrThrow({ where: { id: (await plain.json()).paymentId } })).method).toBe("CASH");
  expect((await pay({ amount: 170000, method: "CHEQUE" })).status()).toBe(400);

  // Adding a member records the plan price by the method chosen.
  const added = await request.post(`${baseURL}/api/${f.slug}/members`, {
    data: { fullName: "Transfer Tono", email: `tono-${f.slug}@test.local`, phoneWhatsapp: `0813${Date.now().toString().slice(-8)}`, planId: f.plan.id, method: "TRANSFER" },
  });
  expect(added.ok(), await added.text()).toBeTruthy();
  const tono = await prisma.member.findFirstOrThrow({ where: { gymId: f.gym.id, fullName: "Transfer Tono" } });
  expect((await prisma.payment.findFirstOrThrow({ where: { memberId: tono.id } })).method).toBe("TRANSFER");

  // A walk-in day pass paid at the desk, and a guest request approved after a transfer (its default).
  const dayPlan = await prisma.dayPassPlan.create({ data: { gymId: f.gym.id, name: "Single visit", price: 50000 } });
  const walk = await request.post(`${baseURL}/api/${f.slug}/attendance/walk-in`, { data: { dayPassPlanId: dayPlan.id, fullName: "Walk Wati", method: "QRIS" } });
  expect(walk.status()).toBe(201);
  expect((await prisma.guestPass.findUniqueOrThrow({ where: { id: (await walk.json()).id } })).method).toBe("QRIS");
  const asked = await prisma.guestPass.create({
    data: { gymId: f.gym.id, dayPassPlanId: dayPlan.id, fullName: "Guest Gita", phoneWhatsapp: "v1:x", phoneWhatsappLookup: `gita-${f.slug}`, amount: 50000 },
  });
  expect((await request.post(`${baseURL}/api/${f.slug}/guest-passes/${asked.id}`, { data: { action: "approve" } })).ok()).toBeTruthy();
  expect((await prisma.guestPass.findUniqueOrThrow({ where: { id: asked.id } })).method).toBe("TRANSFER");

  // Finance splits this month by method, and Recent payments says how each was paid.
  const finance = await (await request.get(`${baseURL}/${f.slug}/finance`)).text();
  for (const label of [">QRIS<", ">Cash<", ">Transfer<"]) expect(finance).toContain(label);
  expect(finance).toContain("Paid by");

  // The export's Method column carries it too.
  const { rows } = await fetchSheet(request, baseURL!, f.slug, "?report=transactions");
  const methodCol = rows[0].indexOf("Method");
  const methods = rows.slice(1).map((r) => r[methodCol]);
  expect(methods).toEqual(expect.arrayContaining(["QRIS", "Cash", "Transfer"]));
});

test("a desk payment entered a day late shows on Finance on the day it was received, not the day it was typed in", async ({ request, baseURL }) => {
  const f = await makeGym();
  await prisma.gym.update({ where: { id: f.gym.id }, data: { timezone: "Asia/Makassar" } });
  // Typed in at 07:34 WITA on 5 Nov, for money received on 4 Nov ("Date received").
  const typedIn = new Date("2026-11-04T23:34:22Z");
  await prisma.payment.create({
    data: { gymId: f.gym.id, memberId: f.member.id, planId: f.plan.id, provider: "CASH", method: "CASH", amount: 300000, status: "PAID", createdAt: typedIn, paidAt: new Date("2026-11-04T12:00:00Z") },
  });
  await login(request, baseURL!, f.slug, f.owner);
  const finance = await (await request.get(`${baseURL}/${f.slug}/finance`)).text();
  expect(finance).toContain("4/11/2026");
  expect(finance).not.toContain("5/11/2026");
});

test("adding a member can take a special price, or none at all, instead of the plan's", async ({ request, baseURL }) => {
  const f = await makeGym();
  await login(request, baseURL!, f.slug, f.owner);
  const add = (name: string, extra: object) =>
    request.post(`${baseURL}/api/${f.slug}/members`, {
      data: { fullName: name, email: `${name.replace(/\W/g, "").toLowerCase()}-${f.slug}@test.local`, phoneWhatsapp: `0813${Date.now().toString().slice(-8)}`, planId: f.plan.id, ...extra },
    });
  const paymentsOf = async (name: string) => {
    const m = await prisma.member.findFirstOrThrow({ where: { gymId: f.gym.id, fullName: name } });
    return prisma.payment.findMany({ where: { memberId: m.id } });
  };

  expect((await add("Normal Nina", {})).ok()).toBeTruthy();
  expect((await paymentsOf("Normal Nina")).map((p) => Number(p.amount))).toEqual([250000]);
  expect((await add("Special Sari", { amount: 200000, method: "QRIS" })).ok()).toBeTruthy();
  expect((await paymentsOf("Special Sari")).map((p) => [Number(p.amount), p.method])).toEqual([[200000, "QRIS"]]);
  // Free: active member, nothing recorded as paid.
  expect((await add("Free Fajar", { amount: 0 })).ok()).toBeTruthy();
  expect(await paymentsOf("Free Fajar")).toEqual([]);
  expect((await prisma.member.findFirstOrThrow({ where: { gymId: f.gym.id, fullName: "Free Fajar" } })).status).toBe("ACTIVE");
  expect((await add("Minus Mira", { amount: -5 })).status()).toBe(400);
});
