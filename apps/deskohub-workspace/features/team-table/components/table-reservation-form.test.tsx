import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import type { AdvertisedPriceRequest } from "@deskohub/workspace-domain/features/checkout/advertised-price";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Effect, Schema } from "effect";
import { mockBrowserAccountSession } from "@/features/account/account-session.test-utils";
import {
  getReservationForm,
  publishQuoteTool,
} from "@/features/agent-tools/webmcp/site-tool-catalog";
import {
  installFakeModelContext,
  publishedQuoteTool,
} from "@/features/agent-tools/webmcp/webmcp.test-utils";
import { getTableCheckoutSummary } from "@/features/checkout/checkout-summary-table";
import { buildTableReservationQuote } from "@/features/checkout/reservation-quote-table";
import { m } from "@/features/i18n";
import { mockCheckoutEmailVerification } from "@/features/reservation/components/use-checkout-email-verification.test-utils";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import {
  createDefaultTableBookingPeople,
  getTableBookingOrder,
  restoreTableBookingPeople,
  tableBookingFormSchema,
  toSubmittedReservationPeople,
} from "@/features/team-table/table-booking-form-values";
import type { TableBookingSelection } from "@/features/team-table/table-booking-selection";
import { currencyCZK } from "@/shared/money/currencies";
import { formatMoney } from "@/shared/money/money";
import { stubFetch } from "@/shared/testing/fetch-stub.test-utils";
import { workspaceUseAction } from "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

registerWorkspaceComponentTestEnv();
mockBrowserAccountSession();
mockCheckoutEmailVerification();
workspaceUseAction.mockReturnValue({
  executeAsync: async () => ({}),
});
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
mock.module("next/image", () => ({
  default: ({ src, alt }: { src: string; alt: string }) => (
    <span data-image={src} data-alt={alt} />
  ),
}));
mock.module("@/features/cookie-consent", () => ({
  useVisitorConsent: () => false,
  visitorConsent: { accepts: () => false },
}));
mock.module("@/features/reservation/actions/prepare-pay-state", () => ({
  preparePayState: async () => ({}),
}));
mock.module("@/features/reservation/actions/get-advertised-price", () => ({
  getAdvertisedPrices: async (requests: readonly AdvertisedPriceRequest[]) => ({
    data: await Promise.all(
      requests.flatMap((request) =>
        request.reservation.kind === "table"
          ? [
              Effect.runPromise(
                buildTableReservationQuote(request.reservation.details)
              ).then((quote) => ({
                request,
                advertisedPrice: {
                  kind: "table",
                  advertisedPriceToken: "table-price",
                  quote,
                  summary: getTableCheckoutSummary(quote),
                },
              })),
            ]
          : []
      )
    ),
  }),
}));

const { TableReservationForm, TableReservationFormUnavailable } = await import(
  "./table-reservation-form"
);

const locale = "en-US";
const today = getCurrentWorkspaceDate();
const date = today.add({ days: 2 }).toString();
const fetchBefore = globalThis.fetch;
const queries = new QueryClient({
  defaultOptions: { queries: { retryDelay: 0 } },
});

afterEach(() => {
  cleanup();
  queries.clear();
  window.history.replaceState(null, "", "/");
  globalThis.fetch = fetchBefore;
});
afterAll(unregisterWorkspaceComponentTestEnv);

const availableCalendar = () =>
  Response.json({
    from: today.toString(),
    to: today.add({ months: 6 }).toString(),
    unavailableDates: [],
    reservedDeskWorkstationRequiredDates: [],
    unavailableCoworkTiers: [],
    meetingRoomUnavailable: false,
    officeUnavailable: false,
    unavailableMonitorOptions: [],
    notices: [],
  });

const availableSlots = (
  seats: number,
  entries: readonly {
    readonly startTime: string;
    readonly endTimes: readonly string[];
  }[]
) =>
  Response.json({
    date,
    seats,
    slotMinutes: 15,
    usableFrom: "00:00",
    usableUntil: "17:00",
    availableStarts: entries.map(({ startTime }) => startTime),
    availableEndsByStart: entries,
  });

const renderForm = (
  selection: TableBookingSelection,
  priorDateUnavailable = false,
  invitees: readonly string[] = []
) =>
  render(
    <QueryClientProvider client={queries}>
      <TableReservationForm
        capacities={[4, 6]}
        checkoutCustomer={{ status: "signed-out" }}
        initialValues={{
          ...selection,
          people: {
            contactAttends: true,
            visitors:
              invitees.length > 0
                ? invitees.map((email, index) => ({
                    id: `visitor-${index + 1}`,
                    email,
                    needsOwnPin: true,
                  }))
                : [{ id: "visitor-1", email: "", needsOwnPin: true }],
          },
          name: "",
          email: "",
          phone: "",
          marketingConsent: false,
        }}
        initialAdvertisedPrices={[]}
        initialAvailability={[]}
        locale={locale}
        priorDateUnavailable={priorDateUnavailable}
        today={today.toString()}
      />
    </QueryClientProvider>
  );

test("offers live starts and only the ends for the selected start, and reprices a changed span", async () => {
  let failSlots = false;
  globalThis.fetch = stubFetch(async (input) => {
    const url = new URL(String(input), "https://workspace.example");
    const { searchParams } = url;
    if (searchParams.get("mode") === "table-slots") {
      if (failSlots) return new Response(null, { status: 503 });
      const seats = Number(searchParams.get("seats"));
      const entries =
        seats === 4
          ? [
              { startTime: "09:00", endTimes: ["09:15", "09:30"] },
              { startTime: "09:15", endTimes: ["09:30", "09:45"] },
            ]
          : [{ startTime: "11:00", endTimes: ["11:15"] }];
      return availableSlots(seats, entries);
    }
    return availableCalendar();
  });

  renderForm({ date, startTime: "09:00", endTime: "09:30", seats: 4 }, true, [
    testEmailAddress("table-a"),
    testEmailAddress("table-b"),
    testEmailAddress("table-c"),
  ]);

  await waitFor(() => {
    const submit = document.querySelector<HTMLButtonElement>(
      "[data-reservation-price-loading='true']"
    );
    expect(submit?.disabled).toBe(true);
    expect(submit?.getAttribute("aria-busy")).toBe("true");
    expect(submit?.hasAttribute("data-button-loading")).toBe(true);
  });

  const start = screen.getByRole("combobox", { name: "Start time" });
  const end = screen.getByRole("combobox", { name: "End time" });
  await waitFor(() => {
    expect(
      within(end)
        .getByRole("option", { name: "9:15 AM" })
        .hasAttribute("disabled")
    ).toBe(false);
    expect(
      within(end)
        .getByRole("option", { name: "9:45 AM" })
        .hasAttribute("disabled")
    ).toBe(true);
  });
  const usage = await screen.findByText(
    m.officePeoplePriceTotal({}, { locale })
  );
  expect(usage.nextElementSibling?.textContent).toBe(
    formatMoney(currencyCZK(40_000), locale)
  );

  fireEvent.change(start, { target: { value: "09:15" } });
  expect(
    within(end)
      .getByRole("option", { name: "9:45 AM" })
      .hasAttribute("disabled")
  ).toBe(false);
  fireEvent.change(end, { target: { value: "09:30" } });
  const updatedUsage = await screen.findByText(
    m.officePeoplePriceTotal({}, { locale }),
    {},
    { timeout: 5000 }
  );
  expect(updatedUsage.nextElementSibling?.textContent).toBe(
    formatMoney(currencyCZK(40_000), locale)
  );

  fireEvent.click(
    screen.getByRole("button", {
      name: m.reservationTableAddPerson({}, { locale }),
    })
  );
  const newVisitorInput = document.querySelector<HTMLInputElement>(
    "[data-table-visitor-email='3']"
  );
  expect(newVisitorInput).not.toBeNull();
  if (newVisitorInput) {
    fireEvent.change(newVisitorInput, {
      target: { value: testEmailAddress("table-d") },
    });
  }
  await waitFor(() => {
    expect(
      within(start)
        .getByRole("option", { name: "9:15 AM" })
        .hasAttribute("disabled")
    ).toBe(true);
    expect(
      within(start)
        .getByRole("option", { name: "11:00 AM" })
        .hasAttribute("disabled")
    ).toBe(false);
    expect(end.hasAttribute("disabled")).toBe(true);
  });

  failSlots = true;
  await act(async () => {
    await queries.invalidateQueries({
      queryKey: ["workspace-availability", "table-slots"],
    });
  });
  expect(
    (await screen.findAllByText(m.reservationAvailabilityError({}, { locale })))
      .length
  ).toBeGreaterThan(0);
  expect(
    screen.queryByText(m.reservationTableUnavailable({}, { locale }))
  ).toBeNull();
  expect(
    screen.getByText(m.reservationTableRestoredPastDate({}, { locale }))
  ).toBeDefined();
});

test("loads minimum party availability immediately so date and time stay interactive with the minimum party", async () => {
  const requests: { mode: string | null; seats: string | null }[] = [];
  globalThis.fetch = stubFetch(async (input) => {
    const { searchParams } = new URL(
      String(input),
      "https://workspace.example"
    );
    const mode = searchParams.get("mode");
    const seats = searchParams.get("seats");
    requests.push({ mode, seats });
    return mode === "table-slots"
      ? availableSlots(Number(seats), [
          { startTime: "11:00", endTimes: ["11:15"] },
        ])
      : availableCalendar();
  });

  renderForm({ date, seats: 2, startTime: "", endTime: "" });
  expect(
    document.querySelector('[data-image$="team-table.png"][data-alt=""]')
  ).toBeTruthy();
  const start = screen.getByRole("combobox", { name: "Start time" });
  await within(start).findByRole("option", { name: "11:00 AM" });
  expect(start.hasAttribute("disabled")).toBe(false);
  expect(requests).toContainEqual({ mode: null, seats: "2" });
  expect(requests).toContainEqual({ mode: "table-slots", seats: "2" });
});

test("shows the appropriate degraded state without booking fields", () => {
  const { rerender } = render(
    <TableReservationFormUnavailable inventoryUnavailable locale={locale} />
  );
  expect(
    screen.getByText(m.reservationTableInventoryError({}, { locale }))
  ).toBeDefined();
  expect(screen.queryByRole("combobox")).toBeNull();

  rerender(
    <TableReservationFormUnavailable
      inventoryUnavailable={false}
      locale={locale}
    />
  );
  expect(
    screen.getByText(m.reservationTableNoSizes({}, { locale }))
  ).toBeDefined();
  expect(screen.queryByRole("combobox")).toBeNull();
});

test("defaults to an individual PIN above the visitor email and keeps seat count and pricing", async () => {
  globalThis.fetch = stubFetch(async (input) => {
    const { searchParams } = new URL(
      String(input),
      "https://workspace.example"
    );
    if (searchParams.get("mode") === "table-slots") {
      return availableSlots(Number(searchParams.get("seats")), [
        { startTime: "09:00", endTimes: ["09:30"] },
      ]);
    }
    return availableCalendar();
  });

  renderForm({ date, startTime: "09:00", endTime: "09:30", seats: 2 });

  // Email input is shown by default and required.
  const emailInput = document.querySelector<HTMLInputElement>(
    "[data-table-visitor-email='0']"
  );
  if (!emailInput) throw new Error("Missing guest email");
  expect(emailInput?.required).toBe(true);
  expect(
    document.querySelector("[data-office-people-count]")?.textContent
  ).toBe(m.officePeopleCount({ count: 2, maximum: 6 }, { locale }));

  const checkbox = screen.getByRole("checkbox", {
    name: m.reservationTableNeedsPin({}, { locale }),
  });
  expect(checkbox.getAttribute("aria-checked")).toBe("true");
  expect(
    checkbox.compareDocumentPosition(emailInput) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  fireEvent.click(checkbox);
  expect(document.querySelector("[data-table-visitor-email='0']")).toBeNull();
  expect(
    document.querySelector("[data-office-people-count]")?.textContent
  ).toBe(m.officePeopleCount({ count: 2, maximum: 6 }, { locale }));

  // Pricing still reflects 2 seats.
  const usage = await screen.findByText(
    m.officePeoplePriceTotal({}, { locale })
  );
  expect(usage.nextElementSibling?.textContent).toBe(
    formatMoney(currencyCZK(20_000), locale)
  );

  // Rechecking restores the required email input.
  fireEvent.click(checkbox);
  const restoredInput = document.querySelector<HTMLInputElement>(
    "[data-table-visitor-email='0']"
  );
  expect(restoredInput).not.toBeNull();
  expect(restoredInput?.required).toBe(true);
});

test("keeps all seats through checkout and restoration while excluding opted-out addresses", () => {
  const guest = testEmailAddress("table-invited");
  const booker = testEmailAddress("table-booker");
  const people = createDefaultTableBookingPeople(4);
  const visitors = people.visitors.map((visitor, index) => ({
    ...visitor,
    email: index === 1 ? guest : booker,
    needsOwnPin: index === 1,
  }));
  const input = {
    date,
    startTime: "09:00",
    endTime: "09:30",
    seats: 4,
    name: "Synthetic Booker",
    phone: "+420 777 000 000",
    email: booker,
    marketingConsent: false,
    people: { ...people, visitors },
  };
  const decode = Schema.decodeUnknownSync(tableBookingFormSchema(locale));
  const values = decode(input);
  const recipients = toSubmittedReservationPeople(values.people);
  expect(recipients).toEqual({ contactAttends: true, invitees: [guest] });
  const order = getTableBookingOrder(values);
  expect(order.seats).toBe(4);
  expect(order.email).toBe(booker);
  const restored = restoreTableBookingPeople(recipients, order.seats);
  expect(restored.visitors.map((v) => v.needsOwnPin)).toEqual([
    true,
    false,
    false,
  ]);
  expect(toSubmittedReservationPeople(restored)).toEqual(recipients);
  expect(() => decode({ ...input, email: "" })).toThrow();
  expect(() => decode({ ...input, people })).toThrow();
  for (const email of [guest, booker, "invalid"]) {
    expect(() =>
      decode({
        ...input,
        people: {
          ...people,
          visitors: visitors.map((v, i) =>
            i === 2 ? { ...v, email, needsOwnPin: true } : v
          ),
        },
      })
    ).toThrow();
  }
});

const renderAvailableTable = (invitees: string[] = []) => {
  globalThis.fetch = stubFetch(async (input) => {
    const { searchParams } = new URL(
      String(input),
      "https://workspace.example"
    );
    return searchParams.get("mode") === "table-slots"
      ? availableSlots(Number(searchParams.get("seats")), [
          { startTime: "09:00", endTimes: ["09:30"] },
        ])
      : availableCalendar();
  });
  return renderForm(
    {
      date,
      startTime: "09:00",
      endTime: "09:30",
      seats: Math.max(2, invitees.length + 1),
    },
    false,
    invitees
  );
};

test("signed-out checkout checks guest addresses before asking for access confirmation", async () => {
  const guest = testEmailAddress("table-first");
  const { container } = renderAvailableTable([guest, ""]);
  const next = container.querySelector<HTMLButtonElement>(
    "#reservation-continue"
  );
  const input = container.querySelector<HTMLInputElement>(
    '[data-table-visitor-email="1"]'
  );
  const form = container.querySelector("form");
  if (!next || !input || !form) throw new Error("Missing selection controls");
  await waitFor(() => expect(next.disabled).toBe(false), { timeout: 5000 });
  for (const value of ["", "invalid", guest]) {
    fireEvent.change(input, { target: { value } });
    await act(async () => {
      fireEvent.submit(form);
    });
    expect(
      await screen.findByText(
        (value === guest
          ? m.officePeopleDuplicateEmail
          : m.officePeopleInvalidEmail)({}, { locale })
      )
    ).toBeDefined();
    expect(screen.queryByRole("dialog")).toBeNull();
  }
  const checkbox = screen.getAllByRole("checkbox", {
    name: m.reservationTableNeedsPin({}, { locale }),
  })[1];
  if (!checkbox) throw new Error("Missing visitor checkbox");
  fireEvent.click(checkbox);
  fireEvent.submit(form);
  expect(
    await screen.findByText(
      m.reservationTableAccessCodeModalUnemailedNote({ count: 1 }, { locale })
    )
  ).toBeDefined();
});

test("WebMCP cannot submit a larger quote against an unchanged guest list", async () => {
  const context = installFakeModelContext();
  try {
    renderAvailableTable([testEmailAddress("table-existing")]);
    act(() => publishQuoteTool(publishedQuoteTool));
    await waitFor(() => expect(getReservationForm()).toBeDefined());
    const form = getReservationForm()?.current();
    if (!form) throw new Error("Team Table form missing");
    const quote = new URLSearchParams({
      seats: "4",
      date,
      startTime: "09:00",
      endTime: "09:30",
    });
    expect(form.applySelection(quote)).toBe(false);
    expect(form.captureSelection(quote)()).toBe(false);
    quote.set("seats", "2");
    expect(form.captureSelection(quote)()).toBe(true);
    expect(
      screen.getByDisplayValue(testEmailAddress("table-existing"))
    ).toBeDefined();
  } finally {
    act(() => publishQuoteTool(undefined));
    context.uninstall();
  }
});

test("all guests receiving PINs go straight to contact details", async () => {
  const { container } = renderAvailableTable([testEmailAddress("invited")]);
  const form = container.querySelector("form");
  if (!form) throw new Error("Missing form");
  await waitFor(() =>
    expect(
      container.querySelector<HTMLButtonElement>("#reservation-continue")
        ?.disabled
    ).toBe(false)
  );
  fireEvent.submit(form);
  await waitFor(() =>
    expect(new URL(window.location.href).searchParams.get("step")).toBe(
      "contact"
    )
  );
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("acknowledgment counts unchecked guests and Back preserves their choices", async () => {
  const { container } = renderAvailableTable(["", ""]);
  const form = container.querySelector("form");
  if (!form) throw new Error("Missing form");
  await waitFor(() =>
    expect(
      container.querySelector<HTMLButtonElement>("#reservation-continue")
        ?.disabled
    ).toBe(false)
  );
  const boxes = screen.getAllByRole("checkbox", {
    name: m.reservationTableNeedsPin({}, { locale }),
  });
  for (const box of boxes) fireEvent.click(box);
  fireEvent.submit(form);
  const note = m.reservationTableAccessCodeModalUnemailedNote(
    { count: 2 },
    { locale }
  );
  expect(await screen.findByText(note)).toBeDefined();
  fireEvent.click(
    screen.getByRole("button", {
      name: m.reservationTableAccessCodeModalBack({}, { locale }),
    })
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(new URL(window.location.href).searchParams.get("step")).not.toBe(
    "contact"
  );
  expect(boxes.map((box) => box.getAttribute("aria-checked"))).toEqual([
    "false",
    "false",
  ]);
  fireEvent.submit(form);
  fireEvent.click(
    await screen.findByRole("button", {
      name: m.reservationTableAccessAcknowledge({}, { locale }),
    })
  );
  await waitFor(() =>
    expect(new URL(window.location.href).searchParams.get("step")).toBe(
      "contact"
    )
  );
});
