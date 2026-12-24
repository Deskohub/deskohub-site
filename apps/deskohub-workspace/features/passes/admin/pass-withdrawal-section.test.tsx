import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { formatAdministrationPlainDate } from "@/features/administration/formatters";
import { m } from "@/features/administration/i18n";
import { orderIdSchema } from "@/features/order";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import type { AdminPassDetail } from "./pass-reads";

mock.module("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined }),
}));
mock.module("./pass-withdrawal-action", () => ({
  retryAdministrationPassWithdrawal: mock(),
}));

const { PassWithdrawalSection } = await import("./pass-withdrawal-section");

const locale = "en-US";
const date = (value: string) => plainDateStringSchema.make(value);
const formatted = (value: string) =>
  formatAdministrationPlainDate(value, locale);

const withdrawal: NonNullable<AdminPassDetail["withdrawalProgress"]> = {
  passId: orderIdSchema.make("00000000-0000-4000-8000-000000000001"),
  product: "unlimited",
  submittedAt: "2026-12-01T08:00:00Z",
  refundAmount: { value: 450_000, exponent: 2, currency: "CZK" },
  settlement: "in_progress",
  steps: [
    {
      step: "contract_cancellation",
      status: "pending",
      doneAt: null,
      attempts: 0,
      failureCode: null,
      retryAt: null,
    },
  ],
  isHeldUp: false,
  blocker: null,
  days: [{ date: date("2026-12-10"), reason: "not-cancelled", bookedOn: [] }],
  givenAwayDays: [],
};

const render = (changes: Partial<typeof withdrawal> = {}) =>
  renderToStaticMarkup(
    <PassWithdrawalSection
      locale={locale}
      withdrawal={{ ...withdrawal, ...changes }}
    />
  );

test("shows a withdrawal still on time without asking staff to act", () => {
  const html = render();
  expect(html).toContain(m.administrationWithdrawalInProgress({}, { locale }));
  expect(html).not.toContain("<button");
  expect(html).not.toContain(formatted("2026-12-10"));
});

test("names each day that holds the withdrawal up, with what to do and a retry", () => {
  const html = render({
    isHeldUp: true,
    days: [
      { date: date("2026-12-10"), reason: "two-bookings", bookedOn: [] },
      {
        date: date("2026-12-11"),
        reason: "moved-to-kept-day",
        bookedOn: [date("2026-12-03")],
      },
    ],
  });
  expect(html).toContain("<button");
  expect(html).toContain(
    m.administrationWithdrawalNeedsAttention({}, { locale })
  );
  for (const day of ["2026-12-10", "2026-12-11", "2026-12-03"])
    expect(html).toContain(formatted(day));
  expect(html).toContain(m.passesWithdrawalDayTwoBookings({}, { locale }));
});

test("shows where Dotypos has each booking staff moved", () => {
  const html = render({
    isHeldUp: true,
    days: [
      {
        date: date("2026-12-10"),
        reason: "not-cancelled",
        bookedOn: [date("2027-01-04")],
      },
      {
        date: date("2026-12-11"),
        reason: "two-bookings",
        bookedOn: [date("2026-12-11"), date("2027-01-05")],
      },
    ],
    givenAwayDays: [
      { date: date("2026-12-12"), bookedOn: [date("2027-01-06")] },
    ],
  });
  for (const day of ["2027-01-04", "2027-01-05", "2027-01-06"])
    expect(html).toContain(formatted(day));
});

test("says when an unfinished change or Dotypos holds the withdrawal up", () => {
  const changing = render({ blocker: "pass-change", days: [], isHeldUp: true });
  const unread = render({
    blocker: "dotypos-unavailable",
    days: [],
    isHeldUp: true,
  });
  expect(changing).not.toEqual(unread);
  expect(changing).toContain("<button");
  expect(unread).toContain("<button");
});

test("keeps a finished withdrawal in view only for the bookings it left", () => {
  const settled = { days: [], settlement: "settled" } as const;
  expect(render(settled)).toBe("");
  expect(
    render({
      ...settled,
      givenAwayDays: [{ date: date("2026-12-12"), bookedOn: [] }],
    })
  ).toContain(formatted("2026-12-12"));
});
