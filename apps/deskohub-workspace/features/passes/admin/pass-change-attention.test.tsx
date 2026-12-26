import { beforeEach, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { formatAdministrationPlainDate } from "@/features/administration/formatters";
import { m } from "@/features/administration/i18n";
import { orderIdSchema } from "@/features/order";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";

const passId = orderIdSchema.make("00000000-0000-4000-8000-000000000001");
const held = {
  total: 12,
  changes: [
    {
      passId,
      product: "unlimited",
      change: "validity",
      requestedAt: "2026-12-01T08:00:00Z",
      lastAttemptAt: null,
      isBeingUndone: false,
      days: [],
      undecidedBookings: [],
    },
  ],
} as const;

let answer: {
  readonly total: number;
  readonly changes: readonly unknown[];
};
let unreleased: {
  readonly total: number;
  readonly passes: readonly unknown[];
};
let canOpenPass: boolean;
mock.module("./pass-page-data.server", () => ({
  loadHeldPassChanges: () => Promise.resolve(answer),
  loadUnreleasedPasses: () => Promise.resolve(unreleased),
}));
mock.module("./pass-admin-access.server", () => ({
  isAdminPassViewsOpen: () => Promise.resolve(canOpenPass),
}));

const { PassChangeAttention, UnreleasedPassAttention } = await import(
  "./pass-change-attention"
);

const render = async (Attention = PassChangeAttention) =>
  renderToStaticMarkup(
    <RouteLocaleProvider locale="en-US">
      {await Attention({ locale: "en-US" })}
    </RouteLocaleProvider>
  );

beforeEach(() => {
  answer = held;
  unreleased = { total: 0, passes: [] };
  canOpenPass = true;
});

test("counts every held-up change and links to the pass", async () => {
  const html = await render();
  expect(html).toContain("12");
  expect(html).toContain(`/admin/passes/${passId}`);
});

test("asks about a booking nobody can date, and links to its reservation", async () => {
  answer = {
    total: 1,
    changes: [
      {
        ...held.changes[0],
        product: "entry-pack",
        change: "cancel",
        undecidedBookings: [
          { reservationId: "undecided-reservation", day: "2026-12-10" },
        ],
      },
    ],
  };
  // The answer is given on the reservation, whether or not the pass opens.
  canOpenPass = false;
  const html = await render();
  expect(html).toContain("/admin/reservations/undecided-reservation");
  expect(html).toContain(formatAdministrationPlainDate("2026-12-10", "en-US"));
});

test("still warns while the pass pages are closed, without a dead link", async () => {
  canOpenPass = false;
  const html = await render();
  expect(html).toContain("12");
  expect(html).not.toContain("<a");
});

test("shows nothing when no change is held up", async () => {
  answer = { total: 0, changes: [] };
  expect(await render()).toBe("");
  expect(await render(UnreleasedPassAttention)).toBe("");
});

test("shows an ended pass's bookings with their dates in Dotypos and what to do", async () => {
  unreleased = {
    total: 11,
    passes: [
      {
        passId,
        validFrom: "2026-12-05",
        days: [
          {
            date: "2026-12-10",
            reason: "two-bookings",
            bookedOn: ["2026-12-10", "2026-12-14"],
          },
          {
            date: "2026-12-16",
            reason: "not-cancelled",
            bookedOn: ["2026-12-16"],
          },
          {
            date: "2026-12-17",
            reason: "not-cancelled",
            bookedOn: ["2026-12-21"],
          },
          { date: "2026-12-18", reason: "not-cancelled", bookedOn: [] },
          { date: "2026-12-19", reason: "desk-move", bookedOn: [] },
        ],
      },
    ],
  };
  const html = await render(UnreleasedPassAttention);
  expect(html).toContain("11");
  expect(html).toContain(`/admin/passes/${passId}`);
  for (const day of [10, 14, 16, 17, 18, 19, 21])
    expect(html).toContain(
      formatAdministrationPlainDate(`2026-12-${day}`, "en-US")
    );
  const count = (message: string) =>
    html.split(renderToStaticMarkup(message)).length - 1;
  const locale = { locale: "en-US" } as const;
  // The two days whose bookings weren't moved share a line.
  expect(count(m.passesUnreleasedNotCancelled({}, locale))).toBe(2);
  expect(count(m.passesUnreleasedTwoBookings({}, locale))).toBe(1);
  expect(count(m.passesWithdrawalDayDeskMove({}, locale))).toBe(1);
  expect(count(m.passesUnreleasedNotFound({}, locale))).toBe(0);
});
