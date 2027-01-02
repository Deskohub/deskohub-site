import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  type AdvertisedPrice,
  type AdvertisedPriceRequest,
  advertisedPriceKeys,
} from "@deskohub/workspace-domain/features/checkout/advertised-price";
import { getCoworkDateAdvertisedPriceRequests } from "@deskohub/workspace-domain/features/reservation/cowork-advertised-price";
import {
  coworkReservationDefaultValues,
  coworkReservationSchema,
  getCoworkCurrentReservationOrder,
} from "@deskohub/workspace-domain/features/reservation/cowork-reservation.i18n";
import { getCoworkPageOfferings } from "@deskohub/workspace-domain/features/reservation/reservation-page-offerings";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { Schema } from "effect";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { makeBrowserAccountSession } from "@/features/account/account-session.test-utils";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { publishQuoteTool } from "@/features/agent-tools/webmcp/site-tool-catalog";
import {
  agentToolEventStream,
  installFakeModelContext,
  mockAgentToolEndpoint,
  publishedQuoteTool,
} from "@/features/agent-tools/webmcp/webmcp.test-utils";
import {
  buildCoworkCheckoutSummary,
  buildCoworkReservationQuote,
} from "@/features/checkout/checkout-quote.test-utils";
import { PublicOfferingsStructuredData } from "@/features/checkout/components/public-offerings-structured-data";
import {
  getWorkspaceProductByTier,
  workspaceCoworkCurrentTiers,
  workspaceProductMonitorOptions,
} from "@/features/checkout/product-catalog";
import {
  getWorkspaceProductMessage,
  getWorkspaceProductTierTitle,
  workspaceProductTierCardMessages,
} from "@/features/checkout/product-catalog.i18n";
import { discountIdSchema } from "@/features/discounts/contracts";
import { type Locale, m } from "@/features/i18n";
import { orderIdSchema } from "@/features/order";
import {
  continueAndSubmitReservation,
  mockReservationCheckoutStep,
} from "@/features/reservation/components/reservation-checkout-step.test-utils";
import { mockCheckoutEmailVerification } from "@/features/reservation/components/use-checkout-email-verification.test-utils";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import {
  getCoworkAvailabilityQueries,
  getWorkspaceAvailabilityRange,
  workspaceAvailabilityKeys,
} from "@/features/reservation/workspace-availability";
import { currencyCZK } from "@/shared/money/currencies";
import { formatMoney } from "@/shared/money/money";
import { elementOf } from "@/shared/testing/dom-element.test-utils";
import { stubFetch } from "@/shared/testing/fetch-stub.test-utils";
import {
  workspaceRouterPush as push,
  workspaceRouterRefresh,
  workspaceUseAction,
  workspaceUseSearchParams,
} from "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import type { useWorkspaceAction } from "@/shared/utils/use-workspace-action";
import { isLinkedWorkstationAutoAdded } from "../cowork-workstation-origin-link";
import { formatCoworkOvernightStay } from "./cowork-stay-display";

const testEmailAddressForAda = testEmailAddress("ada");

registerWorkspaceComponentTestEnv();

const { getImageProps } = await import("next/image");

mock.module("next/image", () => ({
  // Bun resolves static image imports to their file path.
  default: ({
    fetchPriority,
    preload,
    sizes,
    src,
  }: {
    readonly fetchPriority?: string;
    readonly preload?: boolean;
    readonly sizes?: string;
    readonly src: string;
  }) => (
    <span
      data-image-fetch-priority={fetchPriority}
      data-image-preload={preload ? "" : undefined}
      data-image-sizes={sizes}
      data-image-src={src}
    />
  ),
  getImageProps,
}));

const executeAsync = mock<
  ReturnType<typeof useWorkspaceAction>["executeAsync"]
>(() => Promise.resolve({}));
/** Reads the checkout fields these tests check from the first submission. */
const firstCheckoutSubmission = () =>
  Schema.decodeUnknownSync(
    Schema.Struct({
      advertisedPriceToken: Schema.optional(Schema.String),
      reservation: Schema.optional(
        Schema.Struct({
          date: Schema.optional(Schema.String),
          entryTier: Schema.optional(Schema.String),
          monitorOption: Schema.optional(Schema.String),
          stay: Schema.optional(Schema.String),
        })
      ),
    })
  )(executeAsync.mock.calls[0]?.[0]);
const getAdvertisedPrices = mock(
  (requests: ReadonlyArray<AdvertisedPriceRequest>) =>
    Promise.resolve(advertisedPricesResult(requests))
);

// Who is signed in when the form looks up the customer's own bookings.
const accountSession = makeBrowserAccountSession();
mock.module("@/features/account/auth.client", () => ({
  authClient: accountSession.authClient,
}));

mock.module("@/features/cookie-consent", () => ({
  useVisitorConsent: () => false,
  visitorConsent: { accepts: () => false },
}));

mock.module("@/features/reservation/actions/get-advertised-price", () => ({
  getAdvertisedPrices,
}));

mock.module("@/features/reservation/actions/prepare-pay-state", () => ({
  preparePayState: mock(),
}));

mock.module("@/features/reservation/actions/submit-reservation", () => ({
  submitReservation: mock(),
}));

mockCheckoutEmailVerification();
const checkoutStep = mockReservationCheckoutStep();

const { CoworkReservationForm, CoworkReservationFormFallback } = await import(
  "./cowork-reservation-form"
);

const money = (value: number) => ({
  value,
  exponent: 2,
  currency: "CZK",
});

const basicDiscountedQuote = buildCoworkReservationQuote(
  {
    entryTier: "open-space",
    coffee: true,
    date: "2099-07-30",
  },
  {
    discountQuote: {
      product: { kind: "cowork", tier: "open-space" },
      discountableSubtotal: money(29_000),
      discounts: [
        {
          discount: {
            id: Schema.decodeUnknownSync(discountIdSchema)("summer-sale"),
            label: "Summer sale",
            adjustment: { kind: "percentage", basisPoints: 5000 },
          },
          subtotalBefore: money(29_000),
          amount: money(14_500),
          subtotalAfter: money(14_500),
        },
      ],
      totalDiscount: money(14_500),
      discountedSubtotal: money(14_500),
    },
  }
);

const availabilityResponse = {
  date: "2099-07-30",
  from: "2099-07-30",
  to: "2100-01-30",
  unavailableDates: [],
  reservedDeskWorkstationRequiredDates: [],
  unavailableCoworkTiers: [],
  meetingRoomUnavailable: false,
  officeUnavailable: false,
  unavailableMonitorOptions: [],
  notices: [],
};

const advertisedPriceResponse = {
  kind: "cowork" as const,
  quote: basicDiscountedQuote,
  summary: buildCoworkCheckoutSummary(
    {
      entryTier: "open-space",
      coffee: true,
      date: "2099-07-30",
    },
    {
      discountQuote: {
        product: { kind: "cowork", tier: "open-space" },
        discountableSubtotal: money(29_000),
        discounts: basicDiscountedQuote.payment.discounts,
        totalDiscount: money(14_500),
        discountedSubtotal: money(14_500),
      },
    }
  ),
  advertisedPriceToken: "sealed-advertised-price",
};

function advertisedPricesResult(
  requests: ReadonlyArray<AdvertisedPriceRequest>,
  getPrice: (request: AdvertisedPriceRequest) => AdvertisedPrice = () =>
    advertisedPriceResponse
) {
  return {
    data: requests.map((request) => ({
      request,
      advertisedPrice: getPrice(request),
    })),
  };
}

const reservedDeskPrice = getWorkspaceProductByTier("reserved-desk").price;
// Testing Library's default normalizer turns the price's no-break space into
// a plain space.
const openSpaceOriginalPriceText = () =>
  m
    .checkoutSummaryOriginalPrice(
      {
        price: formatMoney(
          getWorkspaceProductByTier("open-space").price,
          "en-US"
        ),
      },
      { locale: "en-US" }
    )
    .replaceAll("\u00a0", " ");
const reservedDeskDiscountAmount = money(
  Math.round(reservedDeskPrice.value * 0.2)
);
const reservedDeskDiscountedSubtotal = money(
  reservedDeskPrice.value - reservedDeskDiscountAmount.value
);
const reservedDeskDiscountQuote = {
  product: { kind: "cowork" as const, tier: "reserved-desk" as const },
  discountableSubtotal: reservedDeskPrice,
  discounts: [
    {
      discount: {
        id: Schema.decodeUnknownSync(discountIdSchema)("launch-sale"),
        label: "Launch sale",
        adjustment: { kind: "percentage" as const, basisPoints: 2000 },
      },
      subtotalBefore: reservedDeskPrice,
      amount: reservedDeskDiscountAmount,
      subtotalAfter: reservedDeskDiscountedSubtotal,
    },
  ],
  totalDiscount: reservedDeskDiscountAmount,
  discountedSubtotal: reservedDeskDiscountedSubtotal,
};
const reservedDeskAdvertisedPriceResponse = {
  kind: "cowork" as const,
  quote: buildCoworkReservationQuote(
    {
      entryTier: "reserved-desk",
      coffee: true,
      date: "2099-07-30",
    },
    { discountQuote: reservedDeskDiscountQuote }
  ),
  summary: buildCoworkCheckoutSummary(
    {
      entryTier: "reserved-desk",
      coffee: true,
      date: "2099-07-30",
    },
    { discountQuote: reservedDeskDiscountQuote }
  ),
  advertisedPriceToken: "sealed-reserved-desk-advertised-price",
};
const reservedDeskWorkstationAdvertisedPriceResponse = {
  kind: "cowork" as const,
  quote: buildCoworkReservationQuote({
    entryTier: "reserved-desk",
    coffee: true,
    date: "2099-07-30",
    monitorOption: "2x27-qhd",
  }),
  summary: buildCoworkCheckoutSummary({
    entryTier: "reserved-desk",
    coffee: true,
    date: "2099-07-30",
    monitorOption: "2x27-qhd",
  }),
  advertisedPriceToken: "sealed-reserved-desk-workstation-advertised-price",
};

const coworkAdvertisedPriceResponses = {
  "open-space": advertisedPriceResponse,
  "reserved-desk": reservedDeskAdvertisedPriceResponse,
  workstation: reservedDeskWorkstationAdvertisedPriceResponse,
} as const;

const getCoworkAdvertisedPriceResponse = (request: AdvertisedPriceRequest) => {
  if (request.reservation.kind !== "cowork") {
    return coworkAdvertisedPriceResponses["open-space"];
  }
  const { details } = request.reservation;
  if (details.entryTier === "reserved-desk") {
    return details.workstation === true
      ? coworkAdvertisedPriceResponses.workstation
      : coworkAdvertisedPriceResponses["reserved-desk"];
  }
  return coworkAdvertisedPriceResponses["open-space"];
};

const jsonResponse = <T,>(body: T, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const today = () => getCurrentWorkspaceDate().toString();

const renderForm = (
  props: Partial<ComponentProps<typeof CoworkReservationForm>> = {},
  queryClient: QueryClient = new QueryClient({
    defaultOptions: {
      queries: { retryDelay: 0 },
    },
  })
) => {
  return render(
    <QueryClientProvider client={queryClient}>
      <CoworkReservationForm
        checkoutCustomer={{
          status: "profile-missing",
          email: testEmailAddressForAda,
          continuesCheckout: false,
        }}
        locale="en-US"
        today={today()}
        {...props}
      />
    </QueryClientProvider>
  );
};

const reservedDeskFormValues = (
  date = "2099-07-30",
  monitorOption?: (typeof workspaceProductMonitorOptions)[number]
) => ({
  ...coworkReservationDefaultValues,
  entryTier: "reserved-desk" as const,
  date,
  monitorOption,
  name: "Ada Lovelace",
  email: testEmailAddressForAda,
  phone: "+420777777777",
});

/** Any requested monitor option, read straight from the query, makes the date available. */
const requiredWorkstationAvailability = (
  date = "2099-07-30",
  monitorOption?: string | null
) => ({
  ...availabilityResponse,
  date,
  unavailableDates: monitorOption ? [] : [date],
  reservedDeskWorkstationRequiredDates: [date],
  unavailableMonitorOptions: ["2x27-qhd"],
});

// Selection queries ask for the selected day alone, not the calendar range.
const selectedDateAvailabilityQuery = (
  entryTier: "open-space" | "reserved-desk",
  date: string
) => ({ kind: "cowork" as const, from: date, to: date, entryTier, date });

const getCalendarDateButton = async (dialog: HTMLElement, date: string) => {
  const targetDate = new Date(`${date}T12:00:00`);
  const currentMonthLabel = within(dialog).getByRole("status").textContent;
  const currentMonthDate = new Date(
    currentMonthLabel?.replace(" ", " 1, ") ?? ""
  );
  const monthsToNavigate =
    (targetDate.getFullYear() - currentMonthDate.getFullYear()) * 12 +
    targetDate.getMonth() -
    currentMonthDate.getMonth();
  for (let month = 0; month < Math.abs(monthsToNavigate); month += 1) {
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", {
          name:
            monthsToNavigate > 0
              ? "Go to the Next Month"
              : "Go to the Previous Month",
        })
      );
    });
  }
  const formattedMonth = targetDate.toLocaleDateString("en-US", {
    month: "long",
  });
  const dateButton = await within(dialog).findByRole("button", {
    name: new RegExp(
      `${formattedMonth} ${targetDate.getDate()}(?:st|nd|rd|th)?, ${targetDate.getFullYear()}`
    ),
  });
  return dateButton;
};

const selectCalendarDate = async (
  view: ReturnType<typeof renderForm>,
  date: string
) => {
  const datePickerButton = view.getByRole("button", {
    name: /Reservation date/i,
  });
  await act(async () => fireEvent.click(datePickerButton));
  const dialog = await within(document.body).findByRole("dialog");
  const dateButton = await getCalendarDateButton(dialog, date);
  expect(elementOf(dateButton, HTMLButtonElement).disabled).toBe(false);
  await act(async () => fireEvent.click(dateButton));
};

// React Day Picker keeps the focused day reachable by keyboard, so a disabled
// day that has focus (the workspace date on open) carries aria-disabled
// instead of the disabled attribute.
const isCalendarDateDisabled = (dateButton: HTMLElement) => {
  const button = elementOf(dateButton, HTMLButtonElement);
  return button.disabled || button.getAttribute("aria-disabled") === "true";
};

const expectFullDatesDisabledAndWorkstationRequiredDatesSelectable =
  async () => {
    const searchParams = new URLSearchParams();
    workspaceUseSearchParams.mockReturnValue(searchParams);
    const availabilityRange = getWorkspaceAvailabilityRange(today());
    const firstAvailableDate = Temporal.PlainDate.from(availabilityRange.from);
    const fullDate = firstAvailableDate.with({
      day: firstAvailableDate.daysInMonth,
    });
    const requiredDate = fullDate.add({ days: 1 });
    expect(fullDate.day).toBe(fullDate.daysInMonth);
    expect(requiredDate.day).toBe(1);
    let requestedAvailabilityRange: { from: string; to: string } | undefined;
    stubFetch((request: RequestInfo | URL) => {
      const url = String(request);
      if (!url.startsWith("/api/workspace/availability")) {
        return Promise.reject(new Error(`Unexpected fetch: ${url}`));
      }

      const searchParams = new URL(url, "http://localhost").searchParams;
      const from = searchParams.get("from");
      const to = searchParams.get("to");
      if (from !== null && to !== null) {
        requestedAvailabilityRange = { from, to };
      }
      return Promise.resolve(
        jsonResponse({
          ...availabilityResponse,
          date: undefined,
          from,
          to,
          unavailableDates: [fullDate.toString(), requiredDate.toString()],
          reservedDeskWorkstationRequiredDates: [requiredDate.toString()],
        })
      );
    });

    const view = renderForm({
      initialValues: reservedDeskFormValues(""),
    });
    const datePickerButton = view.getByRole("button", {
      name: /Reservation date/i,
    });
    await act(async () => fireEvent.click(datePickerButton));
    const dialog = await within(document.body).findByRole("dialog");
    const fullDateButton = await getCalendarDateButton(
      dialog,
      fullDate.toString()
    );
    const requiredDateButton = await getCalendarDateButton(
      dialog,
      requiredDate.toString()
    );

    await waitFor(() => {
      expect(isCalendarDateDisabled(fullDateButton)).toBe(true);
      expect(isCalendarDateDisabled(requiredDateButton)).toBe(false);
      expect(
        view.container.querySelector<HTMLInputElement>("input[name='date']")
          ?.value
      ).toBe("");
    });
    await act(async () => fireEvent.click(fullDateButton));
    expect(
      view.container.querySelector<HTMLInputElement>("input[name='date']")
        ?.value
    ).toBe("");
    if (!requestedAvailabilityRange) {
      throw new Error("Expected a calendar availability range request");
    }
    expect(requestedAvailabilityRange).toEqual({
      from: availabilityRange.from,
      to: availabilityRange.to,
    });
    expect(requestedAvailabilityRange.from <= fullDate.toString()).toBe(true);
    expect(requestedAvailabilityRange.to >= requiredDate.toString()).toBe(true);
  };

const dateOffsetFromToday = (days: number) =>
  Temporal.Now.plainDateISO().add({ days }).toString();

describe("CoworkReservationForm advertised pricing", () => {
  beforeEach(() => {
    workspaceUseSearchParams.mockReturnValue(
      new URLSearchParams(
        `entryTier=open-space&date=2099-07-30&coffee=true&name=Ada%20Lovelace&email=${encodeURIComponent(testEmailAddressForAda)}&phone=%2B420777777777`
      )
    );
    workspaceUseAction.mockReturnValue({
      executeAsync,
      isExecuting: false,
      result: {},
    });
    getAdvertisedPrices.mockImplementation((requests) =>
      Promise.resolve(advertisedPricesResult(requests))
    );
  });

  afterEach(async () => {
    cleanup();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    getAdvertisedPrices.mockClear();
    push.mockClear();
    executeAsync.mockClear();
  });

  afterAll(async () => {
    await unregisterWorkspaceComponentTestEnv();
  });

  describe("with the customer's own booking in the way", () => {
    const date = dateOffsetFromToday(3);
    const contact = {
      name: "Ada Lovelace",
      email: testEmailAddressForAda,
      phone: "+420777777777",
    };
    const checkoutCustomer = {
      status: "linked",
      replacesTypedContact: false,
      existingCustomer: {
        contact,
        otherContact: contact,
        initialMode: "account",
        hasMarketingConsent: true,
      },
    } as const;

    /** Answers with this availability and the customer's own booking. */
    const serve = (
      availability: Partial<WorkspaceAvailability>,
      own: { readonly tier: string; readonly monitorOption?: string }
    ) => {
      accountSession.signIn(customerAccountIdSchema.make("account-a"));
      const fetched = stubFetch((request) =>
        Promise.resolve(
          jsonResponse(
            String(request).startsWith("/api/customer/reservations")
              ? {
                  current: [
                    {
                      orderId: "01a2d599-7790-7bd2-8eb2-f621aaff7ed6",
                      product: { kind: "cowork", tier: own.tier },
                      status: "confirmed",
                      startsAt: `${date}T07:00:00Z`,
                      endsAt: `${date}T15:00:00Z`,
                      bookedSelection: {
                        selection: { monitorOption: own.monitorOption },
                      },
                    },
                  ],
                }
              : { ...availabilityResponse, date, ...availability }
          )
        )
      );
      return () =>
        fetched.mock.calls.filter(([request]) =>
          String(request).startsWith("/api/customer/reservations")
        ).length;
    };
    const notice = ({ container }: ReturnType<typeof renderForm>) =>
      container
        .querySelector("#reservation-repeated-booking-open")
        ?.closest("[data-existing-booking]")
        ?.getAttribute("data-existing-booking");
    const blocked = ({ container }: ReturnType<typeof renderForm>) =>
      container.querySelector("[data-reservation-unavailable=true][disabled]");

    test.each(["2x27-qhd", undefined] as const)(
      "leads to it on a full day with the workstation %s",
      async (monitorOption) => {
        workspaceUseSearchParams.mockReturnValue(new URLSearchParams());
        serve(
          {
            unavailableDates: [date],
            unavailableMonitorOptions: [...workspaceProductMonitorOptions],
          },
          { tier: "reserved-desk", monitorOption }
        );

        const view = renderForm({
          checkoutCustomer,
          initialValues: reservedDeskFormValues(date, monitorOption),
        });

        await waitFor(() => expect(notice(view)).toBe("full"));
        expect(blocked(view)).not.toBeNull();
      }
    );

    test.each([
      ["leads to it", "2x27-qhd", "paid"],
      ["stays silent about another one", "1x32-4k", undefined],
    ] as const)(
      "%s when only the workstation is gone",
      async (_label, monitorOption, expected) => {
        workspaceUseSearchParams.mockReturnValue(new URLSearchParams());
        const reads = serve(
          { unavailableDates: [], unavailableMonitorOptions: ["2x27-qhd"] },
          { tier: "reserved-desk", monitorOption }
        );
        const client = new QueryClient();

        const view = renderForm(
          {
            checkoutCustomer,
            initialValues: reservedDeskFormValues(date, "2x27-qhd"),
          },
          client
        );

        await waitFor(() => expect(blocked(view)).not.toBeNull());
        await waitFor(() => expect(reads()).toBe(1));
        await waitFor(() => expect(client.isFetching()).toBe(0));
        await waitFor(() => expect(notice(view)).toBe(expected));
      }
    );

    test("leads to it after the last entry of a pass paid for it", async () => {
      const passId = orderIdSchema.make("a3bcb9c7-6e85-4874-bd3e-3788103596ba");
      workspaceUseSearchParams.mockReturnValue(new URLSearchParams());
      serve({ unavailableDates: [] }, { tier: "open-space" });

      const view = renderForm({
        checkoutCustomer,
        bookingPasses: {
          packs: [],
          claimedDates: [plainDateStringSchema.make(date)],
        },
        initialEntryPack: { kind: "applied", packId: passId },
        initialValues: { ...coworkReservationDefaultValues, date, ...contact },
      });

      await waitFor(() => expect(notice(view)).toBe("paid"));
    });
  });

  describe("Cowork pass purchase offers", () => {
    const offerLink = (
      view: ReturnType<typeof renderForm>,
      kind: "entry-pack" | "unlimited"
    ) =>
      view.container
        .querySelector(`[data-pass-offer="${kind}"]`)
        ?.closest("a") ?? null;
    const offerQuery = (
      view: ReturnType<typeof renderForm>,
      kind: "entry-pack" | "unlimited"
    ) => {
      const href = offerLink(view, kind)?.getAttribute("href");
      if (!href) throw new Error(`Expected the ${kind} offer link`);
      const url = new URL(href, "https://workspace.example");
      return {
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
      };
    };

    test("omits the cards while the release is off", () => {
      const view = renderForm();
      expect(view.container.querySelector("[data-pass-offer]")).toBeNull();
      expect(
        view.queryByRole("heading", {
          name: m.passPurchaseOffersHeading({}, { locale: "en-US" }),
        })
      ).toBeNull();
    });

    test("omits the cards from a customer the page withholds passes from", () => {
      const view = renderForm({
        entryPackOffered: true,
        passPurchaseOffered: false,
      });
      expect(view.container.querySelector("[data-pass-offer]")).toBeNull();
      expect(
        view.queryByRole("heading", {
          name: m.passPurchaseOffersHeading({}, { locale: "en-US" }),
        })
      ).toBeNull();
    });

    test("places both cards after the reservation form under the section heading", () => {
      const view = renderForm({ entryPackOffered: true });
      const section = view
        .getByRole("heading", {
          name: m.passPurchaseOffersHeading({}, { locale: "en-US" }),
        })
        .closest("section");
      const form = view.container.querySelector("form");
      if (!section || !form) throw new Error("Expected the form and offers");
      expect(form.contains(section)).toBe(false);
      expect(
        form.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
      expect(section.querySelectorAll("[data-pass-offer]").length).toBe(2);
      expect(
        view.getByRole("link", {
          name: m.entryPackOfferLabel(
            { tier: m.passTierOpenSpace({}, { locale: "en-US" }) },
            { locale: "en-US" }
          ),
        })
      ).toBe(elementOf(offerLink(view, "entry-pack"), HTMLAnchorElement));
    });

    test("links both products with the latest choices as they change and clear", async () => {
      const view = renderForm({ entryPackOffered: true });
      expect(offerQuery(view, "entry-pack")).toEqual({
        path: "/en-US/passes/entry-pack",
        query: { tier: "open-space" },
      });
      expect(offerQuery(view, "unlimited")).toEqual({
        path: "/en-US/passes/unlimited",
        query: { tier: "open-space", startDate: "2099-07-30", coffee: "true" },
      });

      await act(async () => {
        fireEvent.click(view.getByRole("switch", { name: /Coffee/i }));
      });
      expect(offerQuery(view, "unlimited").query).toEqual({
        tier: "open-space",
        startDate: "2099-07-30",
      });

      fireEvent.click(view.getByRole("radio", { name: /Reserved Desk/i }));
      expect(offerQuery(view, "entry-pack").query).toEqual({
        tier: "reserved-desk",
      });
      expect(offerQuery(view, "unlimited").query).toEqual({
        tier: "reserved-desk",
        startDate: "2099-07-30",
      });

      await act(async () => {
        fireEvent.click(
          view.getByRole("switch", { name: /Monitor workstation/i })
        );
      });
      // Turning the workstation on picks its first monitor option.
      await waitFor(() => {
        expect(offerQuery(view, "unlimited").query.monitorOption).toBe(
          "2x27-qhd"
        );
      });
      expect(offerQuery(view, "entry-pack").query).toEqual({
        tier: "reserved-desk-workstation",
      });
      expect(offerQuery(view, "unlimited").query).toEqual({
        tier: "reserved-desk-workstation",
        startDate: "2099-07-30",
        monitorOption: "2x27-qhd",
      });

      await act(async () => {
        fireEvent.click(
          view.getByRole("switch", { name: /Monitor workstation/i })
        );
      });
      await selectCalendarDate(view, "2099-07-29");
      expect(offerQuery(view, "entry-pack").query).toEqual({
        tier: "reserved-desk",
      });
      expect(offerQuery(view, "unlimited").query).toEqual({
        tier: "reserved-desk",
        startDate: "2099-07-29",
      });
    });

    test("shows the expiry of an Unlimited pass starting on the reservation date", () => {
      const view = renderForm({
        entryPackOffered: true,
        initialValues: reservedDeskFormValues("2099-07-30"),
      });
      expect(
        offerLink(view, "unlimited")
          ?.querySelector("time")
          ?.getAttribute("dateTime")
      ).toBe("2099-08-29");
    });

    test("starts the Unlimited pass today when the draft has no day", () => {
      const view = renderForm({
        entryPackOffered: true,
        initialValues: reservedDeskFormValues(""),
      });
      expect(offerQuery(view, "unlimited").query).toEqual({
        tier: "reserved-desk",
      });
      expect(
        offerLink(view, "unlimited")
          ?.querySelector("time")
          ?.getAttribute("dateTime")
      ).toBe(Temporal.PlainDate.from(today()).add({ days: 30 }).toString());
    });

    test("omits the cards for an overnight stay", () => {
      const view = renderForm({
        entryPackOffered: true,
        overnightStayOffered: true,
        initialValues: { ...reservedDeskFormValues(), stay: "overnight" },
      });
      expect(view.container.querySelector("[data-pass-offer]")).toBeNull();
    });

    test("omits the cards at the contact step", () => {
      checkoutStep.initial = "contact";
      try {
        const view = renderForm({
          entryPackOffered: true,
          initialValues: reservedDeskFormValues(),
        });
        expect(view.container.querySelector("[data-pass-offer]")).toBeNull();
      } finally {
        checkoutStep.initial = "selection";
      }
    });
  });

  describe("Entry pack booking", () => {
    const openSpacePack = {
      id: orderIdSchema.make("a3bcb9c7-6e85-4874-bd3e-3788103596ba"),
      tier: "open-space" as const,
      entryCount: 5 as const,
      entriesLeft: 3,
      validFrom: plainDateStringSchema.make("2099-07-01"),
      validUntil: plainDateStringSchema.make("2099-09-01"),
    };
    const bookingPasses = { packs: [openSpacePack], claimedDates: [] };
    const initialValues = {
      ...coworkReservationDefaultValues,
      date: "2099-07-30",
    };

    test("keeps the purchase cards away while a held pack is offered or used", async () => {
      stubFetch(() => Promise.resolve(jsonResponse(availabilityResponse)));
      const view = renderForm({
        bookingPasses,
        entryPackOffered: true,
        initialValues,
      });
      const usePass = await view.findByRole("button", { name: "Use pass" });
      expect(view.container.querySelector("[data-pass-offer]")).toBeNull();
      fireEvent.click(usePass);
      expect(view.container.querySelector("[data-pass-offer]")).toBeNull();
    });

    test("applies the offered pack and keeps the ordinary tier enabled", async () => {
      stubFetch(() => Promise.resolve(jsonResponse(availabilityResponse)));
      const view = renderForm({ bookingPasses, initialValues });
      fireEvent.click(await view.findByRole("button", { name: "Use pass" }));

      expect(view.getByText("Booking with your Entry pack")).toBeDefined();
      expect(view.getByText("2 left after this")).toBeDefined();
      expect(view.getByText("Entry pack · 1 entry")).toBeDefined();
      expect(window.location.search).toContain(`pass=${openSpacePack.id}`);
      // The pack was bought four weeks before the day it books, after any
      // withdrawal period. The rule is the one a new buyer reads.
      expect(
        view.container.querySelector('a[href="/en-US/contact"]')?.parentElement
          ?.textContent
      ).toBe(
        m
          .coworkEntryPackBookingNotice({}, { locale: "en-US" })
          .replaceAll(/<\/?contact>/g, "")
      );

      const reservedDesk = elementOf(
        view.getByRole("radio", {
          name: /Reserved Desk/i,
        }),
        HTMLInputElement
      );
      expect(reservedDesk.disabled).toBe(false);
      fireEvent.click(reservedDesk);
      const dialog = await view.findByRole("dialog");
      const keepPack = within(dialog).getByRole("button", {
        name: "Keep using Entry pack",
      });
      expect(document.activeElement).toBe(keepPack);
      fireEvent.click(keepPack);
      expect(reservedDesk.checked).toBe(false);

      fireEvent.click(reservedDesk);
      fireEvent.click(
        within(await view.findByRole("dialog")).getByRole("button", {
          name: "Pay by card",
        })
      );
      expect(reservedDesk.checked).toBe(true);
      expect(view.queryByText("Entry pack · 1 entry")).toBeNull();
      expect(window.location.search).not.toContain("pass=");
    });

    test("does not offer a pack for an already redeemed holder date", () => {
      const view = renderForm({
        bookingPasses: {
          ...bookingPasses,
          claimedDates: [plainDateStringSchema.make(initialValues.date)],
        },
        initialValues,
      });
      expect(view.queryByRole("button", { name: "Use pass" })).toBeNull();
    });

    test("offers a pack only on eligible dates and keeps other tiers bookable", async () => {
      stubFetch(() => Promise.resolve(jsonResponse(availabilityResponse)));
      const date = dateOffsetFromToday(1);
      const coveredDate = plainDateStringSchema.make(dateOffsetFromToday(2));
      const openSpace = {
        ...openSpacePack,
        validFrom: plainDateStringSchema.make(date),
        validUntil: plainDateStringSchema.make(dateOffsetFromToday(30)),
      };
      const reservedDesk = {
        ...openSpace,
        id: orderIdSchema.make("6fd5c251-6506-4697-8006-ca57bb324303"),
        tier: "reserved-desk" as const,
      };
      const view = renderForm({
        bookingPasses: {
          packs: [
            { ...openSpace, unavailableDates: [coveredDate] },
            reservedDesk,
          ],
          claimedDates: [],
        },
        initialValues: { ...initialValues, date },
      });

      await view.findByRole("button", { name: "Use pass" });
      await selectCalendarDate(view, coveredDate);
      await waitFor(() =>
        expect(
          view
            .getByRole("button", { name: "Continue" })
            .hasAttribute("disabled")
        ).toBe(false)
      );
      expect(Boolean(view.queryByRole("button", { name: "Use pass" }))).toBe(
        false
      );

      await selectCalendarDate(view, date);
      await view.findByRole("button", { name: "Use pass" });
      await selectCalendarDate(view, coveredDate);
      fireEvent.click(view.getByRole("radio", { name: /Reserved Desk/i }));
      fireEvent.click(await view.findByRole("button", { name: "Use pass" }));
      expect(window.location.search).toContain(`pass=${reservedDesk.id}`);
      expect(view.getByText("Booking with your Entry pack")).toBeDefined();
    });

    test("a restored pack blocks an ineligible date until the holder picks another day", async () => {
      stubFetch(() => Promise.resolve(jsonResponse(availabilityResponse)));
      const coveredDate = plainDateStringSchema.make(dateOffsetFromToday(1));
      const nextDate = dateOffsetFromToday(2);
      const pack = {
        ...openSpacePack,
        validFrom: coveredDate,
        validUntil: plainDateStringSchema.make(dateOffsetFromToday(30)),
        unavailableDates: [coveredDate],
      };
      const view = renderForm({
        bookingPasses: { packs: [pack], claimedDates: [] },
        initialEntryPack: { kind: "applied", packId: pack.id },
        initialValues: { ...initialValues, date: coveredDate },
      });

      expect(
        Boolean(view.queryByText("This pass can’t be used for booking"))
      ).toBe(true);
      expect(
        view.getByRole("button", { name: "Continue" }).hasAttribute("disabled")
      ).toBe(true);
      fireEvent.click(view.getByRole("button", { name: /Reservation date/i }));
      const dialog = await view.findByRole("dialog");
      const blocked = await getCalendarDateButton(dialog, coveredDate);
      expect(blocked.hasAttribute("disabled")).toBe(true);
      fireEvent.click(await getCalendarDateButton(dialog, nextDate));

      expect(view.getByText("Booking with your Entry pack")).toBeDefined();
      await waitFor(() =>
        expect(
          view
            .getByRole("button", { name: "Continue" })
            .hasAttribute("disabled")
        ).toBe(false)
      );
    });

    const rejectAppliedPack = async (
      release: { readonly earlierBookingReleased?: true } = {}
    ) => {
      const { preparePayState } = await import(
        "@/features/reservation/actions/prepare-pay-state"
      );
      const onSuccess = workspaceUseAction.mock.calls.findLast(
        ([action]) => action === preparePayState
      )?.[1].onSuccess;
      if (!onSuccess) throw new Error("Expected the Pay preparation callback");
      act(() => {
        onSuccess({
          data: {
            status: "error",
            reason: "entry_pack_unavailable",
            message: "fixture",
            ...release,
          },
          input: undefined,
        });
      });
    };

    test("keeps the pack after a conflicting date is rejected and another day is selected", async () => {
      workspaceRouterRefresh.mockClear();
      const view = renderForm({
        bookingPasses,
        initialEntryPack: { kind: "applied", packId: openSpacePack.id },
        initialValues,
      });
      await rejectAppliedPack();
      expect(
        view.getByText("This pass can’t be used for booking")
      ).toBeDefined();
      expect(workspaceRouterRefresh).toHaveBeenCalled();
      await selectCalendarDate(view, "2099-07-31");
      expect(view.getByText("Booking with your Entry pack")).toBeDefined();
    });

    test("says beside the refused pack that the earlier booking is gone", async () => {
      const refusal = async (
        release: Parameters<typeof rejectAppliedPack>[0]
      ) => {
        const view = renderForm({
          bookingPasses,
          initialEntryPack: { kind: "applied", packId: openSpacePack.id },
          initialValues,
        });
        await rejectAppliedPack(release);
        const notice = view
          .getByText("This pass can’t be used for booking")
          .closest("[aria-live]")?.textContent;
        view.unmount();
        return notice;
      };

      const usual = await refusal({});
      expect(usual).toBeTruthy();
      expect(await refusal({ earlierBookingReleased: true })).not.toBe(usual);
    });

    test("offers another eligible pack on the same date after a pack is rejected", async () => {
      stubFetch(() => Promise.resolve(jsonResponse(availabilityResponse)));
      const laterPack = {
        ...openSpacePack,
        id: orderIdSchema.make("6fd5c251-6506-4697-8006-ca57bb324303"),
        validUntil: plainDateStringSchema.make("2099-10-01"),
        entriesLeft: 5,
      };
      const view = renderForm({
        bookingPasses: { packs: [openSpacePack, laterPack], claimedDates: [] },
        initialEntryPack: { kind: "applied", packId: openSpacePack.id },
        initialValues,
      });
      await rejectAppliedPack();
      fireEvent.click(
        view.getByRole("button", { name: "Pay by card instead" })
      );
      expect(await view.findByText("5 of 5 left")).toBeDefined();
      fireEvent.click(view.getByRole("button", { name: "Use pass" }));
      expect(window.location.search).toContain(`pass=${laterPack.id}`);
    });

    test("keeps the selected workstation from a covered pack when changing dates", async () => {
      const date = dateOffsetFromToday(1);
      const nextDate = dateOffsetFromToday(2);
      stubFetch((request: RequestInfo | URL) => {
        const url = new URL(String(request), "http://localhost");
        if (!url.pathname.startsWith("/api/workspace/availability")) {
          return Promise.reject(new Error("Unexpected availability request"));
        }
        const monitor = url.searchParams.get("monitorOption");
        const response =
          url.searchParams.get("date") === date
            ? requiredWorkstationAvailability(date, monitor)
            : {
                ...availabilityResponse,
                reservedDeskWorkstationRequiredDates: [date],
              };
        return Promise.resolve(jsonResponse(response));
      });
      const pack = {
        ...openSpacePack,
        tier: "reserved-desk-workstation" as const,
        validFrom: plainDateStringSchema.make(date),
        validUntil: plainDateStringSchema.make(dateOffsetFromToday(30)),
      };
      const view = renderForm({
        bookingPasses: { packs: [pack], claimedDates: [] },
        initialValues: reservedDeskFormValues(date),
      });
      fireEvent.click(await view.findByRole("button", { name: "Use pass" }));
      await selectCalendarDate(view, nextDate);
      await waitFor(() =>
        expect(
          elementOf(
            view.getByRole("radio", { name: /32.*QHD/i }),
            HTMLInputElement
          ).checked
        ).toBe(true)
      );
      expect(view.getByText("Booking with your Entry pack")).toBeDefined();
    });

    test("shows the same dismissible notice for an unusable link and leaves cash booking available", () => {
      const view = renderForm({
        bookingPasses,
        initialEntryPack: { kind: "invalid-link" },
        initialValues,
      });
      expect(
        view.getByText("This pass can’t be used for booking")
      ).toBeDefined();
      expect(view.queryByText("Entry pack · 1 entry")).toBeNull();
      fireEvent.click(view.getByRole("button", { name: "Close" }));
      expect(
        view.queryByText("This pass can’t be used for booking")
      ).toBeNull();
    });
  });

  test("offers the tier prices the form first shows in the page's structured data", async () => {
    workspaceUseSearchParams.mockReturnValue(new URLSearchParams());
    stubFetch((request: RequestInfo | URL) =>
      Promise.reject(new Error(`Unexpected client fetch: ${String(request)}`))
    );
    const initialValues = {
      ...coworkReservationDefaultValues,
      coffee: false,
      date: "2099-07-30",
    };
    // Both tiers are on sale in what the page preloads.
    const initialAdvertisedPrices = getCoworkDateAdvertisedPriceRequests({
      date: initialValues.date,
      locale: "en-US",
    }).map((request) => ({
      request,
      advertisedPrice: getCoworkAdvertisedPriceResponse(request),
    }));

    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <PublicOfferingsStructuredData
          locale="en-US"
          offerings={getCoworkPageOfferings({
            advertisedPrices: initialAdvertisedPrices,
            coffee: initialValues.coffee,
            date: initialValues.date,
            locale: "en-US",
          })}
        />
        <CoworkReservationForm
          checkoutCustomer={{ status: "signed-out" }}
          initialAdvertisedPrices={initialAdvertisedPrices}
          initialValues={initialValues}
          locale="en-US"
          today="2099-07-30"
        />
      </QueryClientProvider>
    );
    const services = JSON.parse(
      view.container.querySelector('script[type="application/ld+json"]')
        ?.textContent ?? "{}"
    )["@graph"];

    expect(services.map(({ offers }) => offers.price)).toEqual([145, 328]);
    for (const [tier, service] of [
      ["open-space", services[0]],
      ["reserved-desk", services[1]],
    ]) {
      expect(
        view.container.querySelector(`[data-reservation-type-price="${tier}"]`)
          ?.textContent
      ).toContain(
        formatMoney(currencyCZK(service.offers.price * 100), "en-US")
      );
    }
    expect(getAdvertisedPrices).not.toHaveBeenCalled();
  });

  test("renders every page-loaded price and availability without a client request", async () => {
    workspaceUseSearchParams.mockReturnValue(new URLSearchParams());
    const fetchCalls = stubFetch((request: RequestInfo | URL) =>
      Promise.reject(new Error(`Unexpected client fetch: ${String(request)}`))
    );
    const initialValues = {
      ...coworkReservationDefaultValues,
      coffee: false,
      date: "2099-07-30",
    };
    const view = renderForm({
      initialValues,
      initialAdvertisedPrices: getCoworkDateAdvertisedPriceRequests({
        date: "2099-07-30",
        locale: "en-US",
      }).map((request) => ({
        request,
        advertisedPrice: getCoworkAdvertisedPriceResponse(request),
      })),
      initialAvailability: Object.values(
        getCoworkAvailabilityQueries({ ...initialValues, today: "2099-07-30" })
      ).map((query) => ({
        query,
        availability: {
          ...availabilityResponse,
          from: query.from,
          to: query.to,
        },
        loadedAt: Date.now(),
      })),
      today: "2099-07-30",
    });

    for (const tier of ["open-space", "reserved-desk"]) {
      const price = view.container.querySelector(
        `[data-reservation-type-price="${tier}"]`
      );
      expect(price?.querySelector("[data-slot='skeleton']")).toBeNull();
    }
    expect(
      view.container
        .querySelector("[data-reservation-coffee-price]")
        ?.querySelector("[data-slot='skeleton']")
    ).toBeNull();
    expect(
      view.getByRole("button", { name: "Continue" }).hasAttribute("disabled")
    ).toBe(false);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(getAdvertisedPrices).not.toHaveBeenCalled();
    expect(fetchCalls).not.toHaveBeenCalled();
  });

  test("announces two closures with the same hours apart", () => {
    workspaceUseSearchParams.mockReturnValue(new URLSearchParams());
    const consoleError = spyOn(console, "error").mockImplementation(() => {});
    const initialValues = {
      ...coworkReservationDefaultValues,
      date: "2099-07-30",
    };
    const notice = { date: "2099-07-30", startsAt: "00:00", endsAt: "24:00" };

    try {
      const view = renderForm({
        initialValues,
        initialAvailability: Object.values(
          getCoworkAvailabilityQueries({
            ...initialValues,
            today: "2099-07-30",
          })
        ).map((query) => ({
          query,
          availability: {
            ...availabilityResponse,
            from: query.from,
            to: query.to,
            notices: [
              { ...notice, summary: "Synthetic closure A" },
              { ...notice, summary: "Synthetic closure B" },
            ],
          },
          loadedAt: Date.now(),
        })),
        today: "2099-07-30",
      });

      expect(
        view.getAllByText(
          m.reservationAvailabilityPartialNotice(
            { startsAt: notice.startsAt, endsAt: notice.endsAt },
            { locale: "en-US" }
          )
        )
      ).toHaveLength(2);
      expect(
        consoleError.mock.calls.filter(([message]) =>
          String(message).includes("same key")
        )
      ).toEqual([]);
    } finally {
      consoleError.mockRestore();
    }
  });

  test("shows validation messages when required customer fields are empty", async () => {
    workspaceUseSearchParams.mockReturnValue(
      new URLSearchParams("entryTier=open-space&date=2099-07-30&coffee=true")
    );
    stubFetch((request: RequestInfo | URL) => {
      const url = String(request);
      if (url.startsWith("/api/workspace/availability")) {
        return Promise.resolve(jsonResponse(availabilityResponse));
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    const view = renderForm({ checkoutCustomer: { status: "signed-out" } });
    const continueButton = elementOf(
      view.getByRole("button", {
        name: "Continue",
      }),
      HTMLButtonElement
    );
    await waitFor(
      () => {
        expect(continueButton.hasAttribute("disabled")).toBe(false);
      },
      { timeout: 5000 }
    );

    await continueAndSubmitReservation(continueButton);

    expect(await view.findByText("Email is required.")).toBeDefined();
    expect(view.getByText("Phone is required.")).toBeDefined();
    expect(view.getByText("Name must be at least 2 characters.")).toBeDefined();
    expect(executeAsync).not.toHaveBeenCalled();
  });

  test("shows billing validation without errors for empty optional fields", async () => {
    workspaceUseSearchParams.mockReturnValue(
      new URLSearchParams("entryTier=open-space&date=2099-07-30&coffee=true")
    );
    stubFetch((request: RequestInfo | URL) => {
      const url = String(request);
      if (url.startsWith("/api/workspace/availability")) {
        return Promise.resolve(jsonResponse(availabilityResponse));
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    const view = renderForm();
    const continueButton = view.getByRole("button", { name: "Continue" });
    await waitFor(
      () => {
        expect(continueButton.hasAttribute("disabled")).toBe(false);
      },
      { timeout: 5000 }
    );

    fireEvent.click(continueButton);
    await waitFor(() => expect(continueButton.id).toBe("reservation-submit"));
    fireEvent.click(view.getByRole("checkbox", { name: "Create invoice" }));
    fireEvent.click(continueButton);

    expect(await view.findAllByText("This field is required.")).toHaveLength(3);
    expect(view.queryByText("undefined")).toBeNull();
    expect(view.queryByText("Expected string, got undefined")).toBeNull();
    expect(executeAsync).not.toHaveBeenCalled();
  });

  test("does not render catalog prices before a backend quote is available", () => {
    workspaceUseSearchParams.mockReturnValue(
      new URLSearchParams("entryTier=open-space")
    );
    getAdvertisedPrices.mockImplementation(() => new Promise(() => undefined));

    const view = renderForm();
    const priceRows = Array.from(
      view.container.querySelectorAll("[data-reservation-type-price]")
    );

    expect(priceRows).toHaveLength(2);
    expect(
      priceRows.every(
        (price) =>
          price.getAttribute("data-reservation-type-price-ready") === "false" &&
          price.querySelector("[data-slot='skeleton']")
      )
    ).toBe(true);
    expect(
      view.container.querySelector(
        "[data-reservation-coffee-price] [data-slot='skeleton']"
      )
    ).not.toBeNull();
    // The contact details wait at the next step.
    expect(view.container.querySelector('input[name="email"]')).not.toBeNull();
    expect(
      view.getByRole("button", { name: "Continue" }).hasAttribute("disabled")
    ).toBe(true);
    expect(getAdvertisedPrices).not.toHaveBeenCalled();
    view.unmount();
  });

  test("renders discounts accessibly and blocks checkout while the selected tier price loads", async () => {
    const advertisedRequests: AdvertisedPriceRequest[] = [];
    let reservedDeskBatchCount = 0;
    let resolveReservedDeskRequest:
      | ((response: ReturnType<typeof advertisedPricesResult>) => void)
      | undefined;
    getAdvertisedPrices.mockImplementation((requests) => {
      advertisedRequests.push(...requests);
      const includesReservedDesk = requests.some(
        ({ reservation }) =>
          reservation.kind === "cowork" &&
          reservation.details.entryTier === "reserved-desk"
      );
      if (includesReservedDesk && reservedDeskBatchCount++ > 0) {
        return new Promise((resolve) => {
          resolveReservedDeskRequest = resolve;
        });
      }
      return Promise.resolve(
        advertisedPricesResult(
          requests.filter(
            ({ reservation }) =>
              reservation.kind !== "cowork" ||
              reservation.details.entryTier !== "reserved-desk"
          )
        )
      );
    });
    stubFetch((request: RequestInfo | URL) => {
      const url = String(request);
      if (url.startsWith("/api/workspace/availability")) {
        return Promise.resolve(jsonResponse(availabilityResponse));
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    const view = renderForm();

    expect(
      await view.findByText(openSpaceOriginalPriceText(), {}, { timeout: 5000 })
    ).toBeDefined();
    expect(view.getByText(/discounted price.*145/i)).toBeDefined();
    expect(
      view.getByRole("button", { name: /discount.*Open Space/i })
    ).toBeDefined();
    const openSpacePrice = view.container.querySelector(
      '[data-reservation-type-price="open-space"]'
    );
    expect(openSpacePrice?.textContent).toContain("/ day");
    expect(openSpacePrice?.querySelector("del")).not.toBeNull();

    await act(async () => {
      fireEvent.click(
        elementOf(
          view.container.querySelector("#reservation-entry-tier-reserved-desk"),
          HTMLElement
        )
      );
    });

    await waitFor(() => {
      expect(
        elementOf(
          view.container.querySelector("#reservation-entry-tier-reserved-desk"),
          HTMLInputElement
        ).checked
      ).toBe(true);
      expect(advertisedRequests).toContainEqual(
        expect.objectContaining({
          reservation: expect.objectContaining({
            details: expect.objectContaining({ entryTier: "reserved-desk" }),
          }),
        })
      );
    });
    expect(
      view.getByRole("button", { name: "Continue" }).hasAttribute("disabled")
    ).toBe(true);
    expect(view.getByText(/discounted price.*145/i)).toBeDefined();

    await act(async () => {
      const reservedDeskRequest = advertisedRequests.find(
        ({ reservation }) =>
          reservation.kind === "cowork" &&
          reservation.details.entryTier === "reserved-desk"
      );
      if (!reservedDeskRequest) {
        throw new Error("Expected the Reserved Desk advertised-price request");
      }
      resolveReservedDeskRequest?.(
        advertisedPricesResult(
          [reservedDeskRequest],
          () => reservedDeskAdvertisedPriceResponse
        )
      );
    });
    await waitFor(() => {
      expect(
        view.getByRole("button", { name: "Continue" }).hasAttribute("disabled")
      ).toBe(false);
    });
    expect(view.getByText(/discounted price.*328/i)).toBeDefined();
  });

  test("shows a retryable error instead of enabling checkout with failed price data", async () => {
    let failAdvertisedPrice = true;
    getAdvertisedPrices.mockImplementation((requests) =>
      Promise.resolve(
        failAdvertisedPrice
          ? { serverError: "unavailable" }
          : advertisedPricesResult(requests)
      )
    );
    stubFetch((request: RequestInfo | URL) => {
      const url = String(request);
      if (url.startsWith("/api/workspace/availability")) {
        return Promise.resolve(jsonResponse(availabilityResponse));
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    const view = renderForm();
    expect(
      (await view.findByRole("alert", {}, { timeout: 10_000 })).textContent
    ).toMatch(/current price could not be loaded/i);
    expect(
      view.getByRole("button", { name: "Continue" }).hasAttribute("disabled")
    ).toBe(true);

    failAdvertisedPrice = false;
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Try again" }));
    });

    await waitFor(() => {
      expect(
        view.getByRole("button", { name: "Continue" }).hasAttribute("disabled")
      ).toBe(false);
    });
  });

  test("prices the workstation addon from both advertised variants without re-pricing on monitor choice", async () => {
    const advertisedRequests: AdvertisedPriceRequest[] = [];
    const availabilityRequests: string[] = [];
    getAdvertisedPrices.mockImplementation((requests) => {
      advertisedRequests.push(...requests);
      return Promise.resolve(
        advertisedPricesResult(requests, getCoworkAdvertisedPriceResponse)
      );
    });
    stubFetch((request: RequestInfo | URL) => {
      const url = String(request);
      if (url.startsWith("/api/workspace/availability")) {
        availabilityRequests.push(url);
        return Promise.resolve(jsonResponse(availabilityResponse));
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    const view = renderForm();
    await view.findByText(openSpaceOriginalPriceText(), {}, { timeout: 3000 });

    // Both Reserved Desk advertised variants are requested up front so the
    // paid workstation addon price is known before the toggle is flipped.
    const workstationRequest = advertisedRequests.find(
      ({ reservation }) =>
        reservation.kind === "cowork" &&
        reservation.details.entryTier === "reserved-desk" &&
        reservation.details.workstation === true
    );
    expect(workstationRequest).toBeDefined();
    for (const request of advertisedRequests) {
      expect(request.reservation.details).not.toHaveProperty("monitorOption");
    }
    expect(
      workstationRequest &&
        workstationRequest.reservation.details.workstation === true
    ).toBe(true);

    await act(async () => {
      fireEvent.click(
        elementOf(
          view.container.querySelector("#reservation-entry-tier-reserved-desk"),
          HTMLElement
        )
      );
    });
    const requestsAfterTierChange = advertisedRequests.length;

    // The advertised workstation price renders before the toggle is flipped.
    const workstationPrice = await waitFor(() => {
      const price = view.container.querySelector(
        "[data-reservation-workstation-price]"
      );
      expect(price?.textContent).toContain("120");
      expect(price?.querySelector("[data-slot='skeleton']")).toBeNull();
      return price;
    });
    expect(workstationPrice).toBeDefined();

    await act(async () => {
      fireEvent.click(
        view.getByRole("switch", { name: /Monitor workstation/i })
      );
    });
    await waitFor(() => {
      expect(
        view.container.querySelector('input[value="2x27-qhd"]')
      ).not.toBeNull();
    });

    // Flipping the toggle and choosing every monitor configuration reuses
    // the already-advertised variants: no new priced request and no
    // fingerprint change, only availability tracks the monitor option.
    for (const monitorOption of workspaceProductMonitorOptions) {
      await act(async () => {
        fireEvent.click(
          elementOf(
            view.container.querySelector(`input[value="${monitorOption}"]`),
            HTMLElement
          )
        );
      });
      await waitFor(() => {
        expect(availabilityRequests.at(-1)).toContain(
          `monitorOption=${monitorOption}`
        );
      });
      expect(advertisedRequests.length).toBe(requestsAfterTierChange);
    }
    for (const request of advertisedRequests) {
      expect(request.reservation.details).not.toHaveProperty("monitorOption");
    }
    const workstationPriceAfterToggle = view.container.querySelector(
      "[data-reservation-workstation-price]"
    );
    expect(workstationPriceAfterToggle?.textContent).toContain("120");

    // Submission with the workstation on carries the workstation advertised
    // token plus the exact selected monitor option.
    await act(async () => {
      fireEvent.click(
        elementOf(
          view.container.querySelector('input[value="2x32-4k"]'),
          HTMLElement
        )
      );
    });
    executeAsync.mockClear();
    await continueAndSubmitReservation(
      elementOf(
        view.getByRole("button", { name: "Continue" }),
        HTMLButtonElement
      )
    );
    await waitFor(() => {
      expect(executeAsync).toHaveBeenCalledTimes(1);
    });
    const workstationSubmission = firstCheckoutSubmission();
    expect(workstationSubmission.advertisedPriceToken).toBe(
      "sealed-reserved-desk-workstation-advertised-price"
    );
    expect(workstationSubmission.reservation?.monitorOption).toBe("2x32-4k");

    // Toggling the workstation off submits the bare variant: no monitor
    // option and the no-workstation advertised token.
    fireEvent.click(view.getByRole("button", { name: "Change" }));
    await act(async () => {
      fireEvent.click(
        view.getByRole("switch", { name: /Monitor workstation/i })
      );
    });
    await waitFor(() => {
      expect(
        view.container.querySelector('input[value="2x27-qhd"]')
      ).toBeNull();
    });
    executeAsync.mockClear();
    await continueAndSubmitReservation(
      elementOf(
        view.getByRole("button", { name: "Continue" }),
        HTMLButtonElement
      )
    );
    await waitFor(() => {
      expect(executeAsync).toHaveBeenCalledTimes(1);
    });
    const bareSubmission = firstCheckoutSubmission();
    expect(bareSubmission.advertisedPriceToken).toBe(
      "sealed-reserved-desk-advertised-price"
    );
    expect(bareSubmission.reservation?.monitorOption).toBeUndefined();
  });

  test("hides a previously shown workstation amount when the same query refresh fails", async () => {
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retryDelay: 0 },
      },
    });
    getAdvertisedPrices.mockImplementation((requests) =>
      Promise.resolve(
        advertisedPricesResult(requests, getCoworkAdvertisedPriceResponse)
      )
    );
    stubFetch((request: RequestInfo | URL) => {
      const url = String(request);
      if (url.startsWith("/api/workspace/availability")) {
        return Promise.resolve(jsonResponse(availabilityResponse));
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    const view = renderForm({}, queryClient);
    await view.findByText(openSpaceOriginalPriceText(), {}, { timeout: 3000 });
    await act(async () => {
      fireEvent.click(
        elementOf(
          view.container.querySelector("#reservation-entry-tier-reserved-desk"),
          HTMLElement
        )
      );
    });
    await waitFor(() => {
      expect(
        view.container.querySelector("[data-reservation-workstation-price]")
          ?.textContent
      ).toContain("120");
    });

    // Force a refresh of the same advertised-price queries while the batch
    // omits the workstation variant, so its refresh terminates in error.
    getAdvertisedPrices.mockImplementation((requests) =>
      Promise.resolve({
        data: requests
          .filter(
            ({ reservation }) =>
              !(
                reservation.kind === "cowork" &&
                reservation.details.entryTier === "reserved-desk" &&
                reservation.details.workstation === true
              )
          )
          .map((request) => ({
            request,
            advertisedPrice: getCoworkAdvertisedPriceResponse(request),
          })),
      })
    );
    await act(async () => {
      await queryClient.refetchQueries({
        queryKey: advertisedPriceKeys.all,
      });
    });

    // The previously displayed amount is gone; only the skeleton remains.
    await waitFor(() => {
      const workstationPrice = view.container.querySelector(
        "[data-reservation-workstation-price]"
      );
      expect(workstationPrice?.textContent).not.toContain("120");
      expect(
        workstationPrice?.querySelector("[data-slot='skeleton']")
      ).not.toBeNull();
    });
    await act(async () => {});
  });

  test("shows one shared optional add-on toggle per tier", async () => {
    workspaceUseSearchParams.mockReturnValue(
      new URLSearchParams("entryTier=open-space&date=2099-07-30")
    );
    stubFetch((request: RequestInfo | URL) => {
      const url = String(request);
      if (url.startsWith("/api/workspace/availability")) {
        return Promise.resolve(jsonResponse(availabilityResponse));
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    const view = renderForm();

    // Both offers render; Open Space carries only the coffee add-on.
    expect(
      view.container.querySelectorAll("[data-reservation-type-option]")
    ).toHaveLength(2);
    const coffeeToggle = view.container.querySelector(
      "[data-cowork-optional-addon-toggle]"
    );
    expect(
      coffeeToggle?.getAttribute("data-cowork-optional-addon-toggle")
    ).toBe("coffee");
    expect(
      view.container.querySelectorAll("[data-cowork-optional-addon-toggle]")
    ).toHaveLength(1);
    expect(
      view.container.querySelector("[data-reservation-coffee-price]")
    ).not.toBeNull();
    expect(
      view.container.querySelector("[data-reservation-workstation-price]")
    ).toBeNull();

    await act(async () => {
      fireEvent.click(
        elementOf(
          view.container.querySelector("#reservation-entry-tier-reserved-desk"),
          HTMLElement
        )
      );
    });

    // Reserved Desk carries only the workstation add-on.
    await waitFor(() => {
      expect(
        view.container
          .querySelector("[data-cowork-optional-addon-toggle]")
          ?.getAttribute("data-cowork-optional-addon-toggle")
      ).toBe("workstation");
    });
    expect(
      view.container.querySelectorAll("[data-cowork-optional-addon-toggle]")
    ).toHaveLength(1);
    expect(
      view.container.querySelector("[data-reservation-workstation-price]")
    ).not.toBeNull();
    expect(
      view.container.querySelector("[data-reservation-coffee-price]")
    ).toBeNull();

    await act(async () => {
      view.unmount();
    });
  });

  describe("coffee after looking at another tier", () => {
    const selectTier = (
      view: ReturnType<typeof renderForm>,
      tier: "open-space" | "reserved-desk"
    ) =>
      act(async () => {
        fireEvent.click(
          elementOf(
            view.container.querySelector(`#reservation-entry-tier-${tier}`),
            HTMLElement
          )
        );
      });
    const coffeeSwitch = (view: ReturnType<typeof renderForm>) =>
      view.container.querySelector(
        '[data-cowork-optional-addon-toggle="coffee"] [role="switch"]'
      );

    beforeEach(() => {
      getAdvertisedPrices.mockImplementation((requests) =>
        Promise.resolve(
          advertisedPricesResult(requests, getCoworkAdvertisedPriceResponse)
        )
      );
      stubFetch(() => Promise.resolve(jsonResponse(availabilityResponse)));
    });

    test.each([false, true])(
      "keeps the customer's choice: %p",
      async (coffee) => {
        const view = renderForm({
          initialValues: {
            ...coworkReservationDefaultValues,
            date: "2099-07-30",
            coffee,
          },
        });

        await selectTier(view, "reserved-desk");
        expect(coffeeSwitch(view)).toBeNull();
        await selectTier(view, "open-space");

        expect(coffeeSwitch(view)?.getAttribute("aria-checked")).toBe(
          String(coffee)
        );
        view.unmount();
      }
    );

    test.each([false, true])(
      "keeps the choice of an order reopened from payment: %p",
      async (coffee) => {
        const view = renderForm({
          initialReservation: getCoworkCurrentReservationOrder(
            Schema.decodeUnknownSync(coworkReservationSchema("CZ"))({
              ...reservedDeskFormValues(),
              entryTier: "open-space",
              coffee,
            })
          ),
        });
        const choice = () =>
          coffeeSwitch(view)?.getAttribute("aria-checked") ?? null;
        expect(choice()).toBe(String(coffee));

        await selectTier(view, "reserved-desk");
        await selectTier(view, "open-space");

        expect(choice()).toBe(String(coffee));
        view.unmount();
      }
    );

    test("doesn't take the coffee a Reserved Desk includes for a choice", async () => {
      const view = renderForm({
        initialValues: { ...reservedDeskFormValues(), coffee: true },
      });

      await selectTier(view, "open-space");

      expect(coffeeSwitch(view)?.getAttribute("aria-checked")).toBe("false");
      view.unmount();
    });
  });

  test("forces the first available paid workstation and submits its advertised variant", async () => {
    const availabilityRequests: string[] = [];
    getAdvertisedPrices.mockImplementation((requests) =>
      Promise.resolve(
        advertisedPricesResult(requests, getCoworkAdvertisedPriceResponse)
      )
    );
    stubFetch((request: RequestInfo | URL) => {
      const url = String(request);
      if (!url.startsWith("/api/workspace/availability")) {
        return Promise.reject(new Error(`Unexpected fetch: ${url}`));
      }

      availabilityRequests.push(url);
      const monitorOption = new URL(url, "http://localhost").searchParams.get(
        "monitorOption"
      );
      return Promise.resolve(
        jsonResponse(
          requiredWorkstationAvailability("2099-07-30", monitorOption)
        )
      );
    });

    const view = renderForm({
      initialValues: reservedDeskFormValues(),
    });
    const workstationSwitch = view.getByRole("switch", {
      name: "Monitor workstation",
    });

    await waitFor(() => {
      expect(
        view.container.querySelector<HTMLInputElement>(
          "input[type='radio'][value='2x32-qhd']"
        )?.checked
      ).toBe(true);
      expect(workstationSwitch.getAttribute("aria-checked")).toBe("true");
      expect(workstationSwitch.hasAttribute("disabled")).toBe(true);
      expect(
        view.getByRole("button", { name: "Continue" }).hasAttribute("disabled")
      ).toBe(false);
    });

    expect(
      availabilityRequests.some((url) => url.includes("monitorOption=2x32-qhd"))
    ).toBe(true);
    expect(
      view.container.querySelector("[data-reservation-workstation-price]")
        ?.textContent
    ).toContain("120");

    fireEvent.click(workstationSwitch);
    expect(workstationSwitch.getAttribute("aria-checked")).toBe("true");

    await continueAndSubmitReservation(
      elementOf(
        view.getByRole("button", { name: "Continue" }),
        HTMLButtonElement
      )
    );
    await waitFor(() => {
      expect(executeAsync).toHaveBeenCalledTimes(1);
    });
    const submission = firstCheckoutSubmission();
    expect(submission.advertisedPriceToken).toBe(
      "sealed-reserved-desk-workstation-advertised-price"
    );
    expect(submission.reservation).toMatchObject({
      date: "2099-07-30",
      entryTier: "reserved-desk",
      monitorOption: "2x32-qhd",
    });
  });

  test("uses one bare availability snapshot for required and selected workstation availability", async () => {
    const searchParams = new URLSearchParams(
      "entryTier=reserved-desk&date=2099-07-30"
    );
    workspaceUseSearchParams.mockReturnValue(searchParams);
    const baseQuery = getWorkspaceAvailabilityRange(today());
    const bareQuery = selectedDateAvailabilityQuery(
      "reserved-desk",
      "2099-07-30"
    );
    const rangeQuery = {
      kind: "cowork" as const,
      from: baseQuery.from,
      to: baseQuery.to,
      entryTier: "reserved-desk" as const,
    };
    const monitorQuery = {
      ...bareQuery,
      monitorOption: "2x32-qhd" as const,
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retryDelay: 0 } },
    });
    queryClient.setQueryData(
      [...workspaceAvailabilityKeys.availability(bareQuery), null],
      {
        ...requiredWorkstationAvailability("2099-07-30"),
        from: bareQuery.from,
        to: bareQuery.to,
      }
    );
    queryClient.setQueryData(
      [...workspaceAvailabilityKeys.availability(monitorQuery), null],
      {
        ...availabilityResponse,
        date: "2099-07-30",
        from: monitorQuery.from,
        to: monitorQuery.to,
        unavailableDates: [],
        reservedDeskWorkstationRequiredDates: [],
        unavailableMonitorOptions: ["2x32-qhd"],
      }
    );
    queryClient.setQueryData(
      [...workspaceAvailabilityKeys.availability(rangeQuery), null],
      {
        ...availabilityResponse,
        date: undefined,
        from: rangeQuery.from,
        to: rangeQuery.to,
      }
    );
    getAdvertisedPrices.mockImplementation((requests) =>
      Promise.resolve(
        advertisedPricesResult(requests, getCoworkAdvertisedPriceResponse)
      )
    );

    let renderCount = 0;
    function CountedReservationForm() {
      renderCount += 1;
      return (
        <CoworkReservationForm
          checkoutCustomer={{ status: "signed-out" }}
          initialValues={reservedDeskFormValues()}
          locale="en-US"
          today={today()}
        />
      );
    }

    const view = render(
      <QueryClientProvider client={queryClient}>
        <CountedReservationForm />
      </QueryClientProvider>
    );
    const selectedMonitor = view.container.querySelector<HTMLInputElement>(
      "input[type='radio'][value='2x32-qhd']"
    );

    await waitFor(() => expect(selectedMonitor?.checked).toBe(true));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(selectedMonitor?.checked).toBe(true);
    expect(selectedMonitor?.disabled).toBe(false);
    expect(
      view.getByRole("button", { name: "Continue" }).hasAttribute("disabled")
    ).toBe(false);
    const settledRenderCount = renderCount;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(renderCount).toBe(settledRenderCount);
    expect(
      view
        .getByRole("switch", { name: "Monitor workstation" })
        .getAttribute("aria-checked")
    ).toBe("true");
  });

  test("blocks checkout when the settled selected-date response closes an otherwise available date", async () => {
    const selectedDate = dateOffsetFromToday(1);
    const searchParams = new URLSearchParams(
      `entryTier=open-space&date=${selectedDate}`
    );
    workspaceUseSearchParams.mockReturnValue(searchParams);
    const baseQuery = getWorkspaceAvailabilityRange(today());
    const rangeQuery = {
      kind: "cowork" as const,
      from: baseQuery.from,
      to: baseQuery.to,
      entryTier: "open-space" as const,
    };
    const selectedDateQuery = selectedDateAvailabilityQuery(
      "open-space",
      selectedDate
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retryDelay: 0 } },
    });
    queryClient.setQueryData(
      [...workspaceAvailabilityKeys.availability(rangeQuery), null],
      {
        ...availabilityResponse,
        date: undefined,
        from: rangeQuery.from,
        to: rangeQuery.to,
        unavailableDates: [],
      }
    );
    stubFetch((request: RequestInfo | URL) => {
      const url = String(request);
      if (!url.startsWith("/api/workspace/availability")) {
        return Promise.reject(new Error(`Unexpected fetch: ${url}`));
      }

      const params = new URL(url, "http://localhost").searchParams;
      const date = params.get("date");
      return Promise.resolve(
        jsonResponse(
          date
            ? {
                ...availabilityResponse,
                date,
                unavailableDates: [selectedDate],
                unavailableCoworkTiers: [],
                unavailableMonitorOptions: [],
              }
            : {
                ...availabilityResponse,
                date: undefined,
                from: params.get("from"),
                to: params.get("to"),
                unavailableDates: [],
              }
        )
      );
    });

    const view = renderForm(
      {
        initialValues: {
          ...coworkReservationDefaultValues,
          entryTier: "open-space",
          date: selectedDate,
          name: "Ada Lovelace",
          email: testEmailAddressForAda,
          phone: "+420777777777",
        },
      },
      queryClient
    );
    await view.findByText(openSpaceOriginalPriceText(), {}, { timeout: 5000 });

    const selectedDateAvailabilityKey = [
      ...workspaceAvailabilityKeys.availability(selectedDateQuery),
      null,
    ];
    await waitFor(() => {
      expect(
        queryClient.getQueryData(selectedDateAvailabilityKey)
      ).toMatchObject({
        date: selectedDate,
        unavailableDates: [selectedDate],
        unavailableCoworkTiers: [],
        unavailableMonitorOptions: [],
      });
    });
    expect(
      queryClient.getQueryData([
        ...workspaceAvailabilityKeys.availability(rangeQuery),
        null,
      ])
    ).toMatchObject({ unavailableDates: [] });

    const continueButton = view.getByRole("button", { name: "Continue" });
    await waitFor(() => {
      expect(continueButton.hasAttribute("disabled")).toBe(true);
    });
    await act(async () => fireEvent.click(continueButton));
    expect(executeAsync).not.toHaveBeenCalled();
    await act(async () => {
      view.unmount();
    });
  });

  test("blocks checkout with an availability error when the selected-date query fails after retries", async () => {
    const selectedDate = dateOffsetFromToday(1);
    const searchParams = new URLSearchParams(
      `entryTier=open-space&date=${selectedDate}&coffee=true&name=Ada%20Lovelace&email=${encodeURIComponent(testEmailAddressForAda)}&phone=%2B420777777777`
    );
    workspaceUseSearchParams.mockReturnValue(searchParams);
    const selectedDateQuery = selectedDateAvailabilityQuery(
      "open-space",
      selectedDate
    );
    const selectedDateQueryKey = [
      ...workspaceAvailabilityKeys.availability(selectedDateQuery),
      null,
    ];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retryDelay: 0 } },
    });
    let selectedDateRequestCount = 0;
    stubFetch((request: RequestInfo | URL) => {
      const url = String(request);
      if (!url.startsWith("/api/workspace/availability")) {
        return Promise.reject(new Error(`Unexpected fetch: ${url}`));
      }

      const params = new URL(url, "http://localhost").searchParams;
      if (params.has("date")) {
        selectedDateRequestCount += 1;
        return Promise.reject(new Error("Selected-date availability failed"));
      }

      return Promise.resolve(
        jsonResponse({
          ...availabilityResponse,
          date: undefined,
          from: params.get("from"),
          to: params.get("to"),
          unavailableDates: [],
        })
      );
    });
    getAdvertisedPrices.mockImplementation((requests) =>
      Promise.resolve(advertisedPricesResult(requests))
    );

    const view = renderForm(
      {
        initialValues: {
          ...coworkReservationDefaultValues,
          entryTier: "open-space",
          date: selectedDate,
          coffee: true,
          name: "Ada Lovelace",
          email: testEmailAddressForAda,
          phone: "+420777777777",
        },
      },
      queryClient
    );
    await view.findByText(openSpaceOriginalPriceText(), {}, { timeout: 5000 });
    await waitFor(() => {
      expect(queryClient.getQueryState(selectedDateQueryKey)?.status).toBe(
        "error"
      );
    });
    expect(selectedDateRequestCount).toBe(4);

    const continueButton = view.getByRole("button", { name: "Continue" });
    expect(continueButton.hasAttribute("disabled")).toBe(true);
    expect(
      view.getByText(m.reservationAvailabilityError({}, { locale: "en-US" }))
    ).toBeDefined();
    await act(async () => fireEvent.click(continueButton));
    expect(executeAsync).not.toHaveBeenCalled();
    await act(async () => {
      view.unmount();
    });
  });

  test("keeps the last settled monitor choices and checkout during a same-date workstation requirement refresh", async () => {
    const selectedDate = dateOffsetFromToday(1);
    const searchParams = new URLSearchParams(
      `entryTier=reserved-desk&date=${selectedDate}`
    );
    workspaceUseSearchParams.mockReturnValue(searchParams);
    const bareQuery = selectedDateAvailabilityQuery(
      "reserved-desk",
      selectedDate
    );
    const bareQueryKey = [
      ...workspaceAvailabilityKeys.availability(bareQuery),
      null,
    ];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retryDelay: 0 } },
    });
    let bareQueryRequestCount = 0;
    let resolveBareQueryRefresh: ((response: Response) => void) | undefined;
    stubFetch((request: RequestInfo | URL) => {
      const url = String(request);
      if (!url.startsWith("/api/workspace/availability")) {
        return Promise.reject(new Error(`Unexpected fetch: ${url}`));
      }

      const params = new URL(url, "http://localhost").searchParams;
      const date = params.get("date");
      const monitorOption = params.get("monitorOption");
      if (!date) {
        return Promise.resolve(
          jsonResponse({
            ...availabilityResponse,
            date: undefined,
            from: params.get("from"),
            to: params.get("to"),
            unavailableDates: [],
          })
        );
      }
      if (date === selectedDate && monitorOption === null) {
        bareQueryRequestCount += 1;
        if (bareQueryRequestCount > 1) {
          return new Promise<Response>((resolve) => {
            resolveBareQueryRefresh = resolve;
          });
        }
        return Promise.resolve(
          jsonResponse({
            ...availabilityResponse,
            date,
            unavailableDates: [],
            reservedDeskWorkstationRequiredDates: [],
            unavailableMonitorOptions: ["2x27-qhd"],
          })
        );
      }
      return Promise.resolve(
        jsonResponse({
          ...availabilityResponse,
          date,
          unavailableDates: [],
          reservedDeskWorkstationRequiredDates: [],
          unavailableMonitorOptions: [],
        })
      );
    });

    const view = renderForm(
      {
        initialValues: reservedDeskFormValues(selectedDate, "2x32-qhd"),
      },
      queryClient
    );
    const unavailableMonitor = view.container.querySelector<HTMLInputElement>(
      "input[type='radio'][value='2x27-qhd']"
    );
    const availableMonitor = view.container.querySelector<HTMLInputElement>(
      "input[type='radio'][value='2x32-qhd']"
    );
    const continueButton = view.getByRole("button", { name: "Continue" });
    await waitFor(() => {
      expect(unavailableMonitor?.disabled).toBe(true);
      expect(availableMonitor?.disabled).toBe(false);
      expect(availableMonitor?.checked).toBe(true);
      expect(continueButton.hasAttribute("disabled")).toBe(false);
    });

    let refresh: Promise<void> | undefined;
    await act(async () => {
      refresh = queryClient.refetchQueries({
        queryKey: bareQueryKey,
        exact: true,
      });
      await waitFor(() => expect(resolveBareQueryRefresh).toBeDefined());
    });
    await waitFor(() => {
      expect(
        queryClient.isFetching({ queryKey: bareQueryKey, exact: true })
      ).toBe(1);
    });

    // A background refresh keeps the last settled answer: checkout stays
    // available and the stale-unavailable monitor stays disabled.
    expect(continueButton.hasAttribute("disabled")).toBe(false);
    expect(unavailableMonitor?.disabled).toBe(true);
    await act(async () => {
      if (!unavailableMonitor) {
        throw new Error("Expected the unavailable monitor radio");
      }
      fireEvent.click(unavailableMonitor);
    });
    expect(unavailableMonitor?.checked).toBe(false);
    expect(availableMonitor?.checked).toBe(true);
    expect(continueButton.hasAttribute("disabled")).toBe(false);

    await act(async () => {
      resolveBareQueryRefresh?.(
        jsonResponse({
          ...availabilityResponse,
          date: selectedDate,
          unavailableDates: [],
          reservedDeskWorkstationRequiredDates: [],
          unavailableMonitorOptions: ["2x32-qhd"],
        })
      );
      await refresh;
    });
    await waitFor(() => {
      expect(unavailableMonitor?.disabled).toBe(false);
      expect(availableMonitor?.disabled).toBe(true);
      expect(continueButton.hasAttribute("disabled")).toBe(true);
    });
    expect(queryClient.getQueryData(bareQueryKey)).toMatchObject({
      unavailableMonitorOptions: ["2x32-qhd"],
    });
    expect(executeAsync).not.toHaveBeenCalled();
    await act(async () => {
      view.unmount();
    });
  });

  test("blocks checkout after a failed workstation availability refetch despite stale data", async () => {
    const selectedDate = dateOffsetFromToday(1);
    const searchParams = new URLSearchParams(
      `entryTier=reserved-desk&date=${selectedDate}`
    );
    workspaceUseSearchParams.mockReturnValue(searchParams);
    const bareQuery = selectedDateAvailabilityQuery(
      "reserved-desk",
      selectedDate
    );
    const bareQueryKey = [
      ...workspaceAvailabilityKeys.availability(bareQuery),
      null,
    ];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retryDelay: 0 } },
    });
    let failBareQuery = false;
    let bareQueryRequestCount = 0;
    stubFetch((request: RequestInfo | URL) => {
      const url = String(request);
      if (!url.startsWith("/api/workspace/availability")) {
        return Promise.reject(new Error(`Unexpected fetch: ${url}`));
      }

      const params = new URL(url, "http://localhost").searchParams;
      const date = params.get("date");
      const monitorOption = params.get("monitorOption");
      if (!date) {
        return Promise.resolve(
          jsonResponse({
            ...availabilityResponse,
            date: undefined,
            from: params.get("from"),
            to: params.get("to"),
            unavailableDates: [],
          })
        );
      }
      if (!monitorOption) {
        if (failBareQuery) {
          bareQueryRequestCount += 1;
          return Promise.reject(
            new Error("Workstation availability refresh failed")
          );
        }

        return Promise.resolve(
          jsonResponse({
            ...availabilityResponse,
            date,
            from: params.get("from"),
            to: params.get("to"),
            unavailableDates: [],
            reservedDeskWorkstationRequiredDates: [],
            unavailableMonitorOptions: [],
          })
        );
      }

      return Promise.resolve(
        jsonResponse({
          ...availabilityResponse,
          date,
          from: params.get("from"),
          to: params.get("to"),
          unavailableDates: [],
          reservedDeskWorkstationRequiredDates: [],
          unavailableMonitorOptions: [],
        })
      );
    });
    getAdvertisedPrices.mockImplementation((requests) =>
      Promise.resolve(
        advertisedPricesResult(requests, getCoworkAdvertisedPriceResponse)
      )
    );

    const view = renderForm(
      {
        locale: "cs-CZ",
        initialValues: reservedDeskFormValues(selectedDate, "2x32-qhd"),
      },
      queryClient
    );
    const continueButton = view.getByRole("button", { name: "Pokračovat" });
    await waitFor(() => {
      expect(continueButton.hasAttribute("disabled")).toBe(false);
      expect(queryClient.getQueryData(bareQueryKey)).toBeDefined();
    });

    failBareQuery = true;
    const refresh = queryClient.refetchQueries({
      queryKey: bareQueryKey,
      exact: true,
    });
    await waitFor(() => {
      expect(bareQueryRequestCount).toBe(4);
      expect(queryClient.getQueryState(bareQueryKey)?.status).toBe("error");
    });
    await act(async () => refresh);

    expect(queryClient.getQueryData(bareQueryKey)).toMatchObject({
      date: selectedDate,
      unavailableDates: [],
      unavailableMonitorOptions: [],
    });
    expect(continueButton.hasAttribute("disabled")).toBe(true);
    expect(
      view.getByText("Nepodařilo se ověřit dostupnost. Zkus to prosím znovu.")
    ).toBeDefined();
    await act(async () => fireEvent.click(continueButton));
    expect(executeAsync).not.toHaveBeenCalled();
    await act(async () => {
      view.unmount();
    });
  });

  test("disables full dates and leaves workstation-required dates selectable before a date is chosen", async () => {
    await expectFullDatesDisabledAndWorkstationRequiredDatesSelectable();
  });

  test("disables a full workspace date on the last day of the month at Prague midnight", async () => {
    const originalTimeZone = process.env.TZ;
    // 23:15 UTC on 29 November is 00:15 on 30 November in Prague (CET, UTC+1).
    process.env.TZ = "UTC";
    setSystemTime(new Date("2026-11-29T23:15:00.000Z"));
    try {
      expect(today()).toBe("2026-11-30");
      await expectFullDatesDisabledAndWorkstationRequiredDatesSelectable();
    } finally {
      setSystemTime();
      if (originalTimeZone === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = originalTimeZone;
      }
    }
  });

  test("keeps range calendar availability while a new selected-date query is pending", async () => {
    const initialDate = dateOffsetFromToday(1);
    const newDate = dateOffsetFromToday(2);
    const unavailableDate = dateOffsetFromToday(4);
    const availabilityRequests: string[] = [];
    let resolveNewDateAvailability: ((response: Response) => void) | undefined;
    stubFetch((request: RequestInfo | URL) => {
      const url = String(request);
      if (!url.startsWith("/api/workspace/availability")) {
        return Promise.reject(new Error(`Unexpected fetch: ${url}`));
      }

      availabilityRequests.push(url);
      const searchParams = new URL(url, "http://localhost").searchParams;
      const date = searchParams.get("date");
      if (!date) {
        return Promise.resolve(
          jsonResponse({
            ...availabilityResponse,
            date: undefined,
            from: searchParams.get("from"),
            to: searchParams.get("to"),
            unavailableDates: [unavailableDate],
          })
        );
      }
      if (date === newDate) {
        return new Promise<Response>((resolve) => {
          resolveNewDateAvailability = resolve;
        });
      }
      return Promise.resolve(
        jsonResponse({
          ...availabilityResponse,
          date,
          unavailableDates: [],
        })
      );
    });

    const view = renderForm({
      initialValues: {
        ...coworkReservationDefaultValues,
        entryTier: "open-space",
        date: initialDate,
        name: "Ada Lovelace",
        email: testEmailAddressForAda,
        phone: "+420777777777",
      },
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => {
      expect(
        availabilityRequests.some(
          (url) => !new URL(url, "http://localhost").searchParams.has("date")
        )
      ).toBe(true);
    });

    await selectCalendarDate(view, newDate);
    await waitFor(() => {
      expect(
        view.container.querySelector<HTMLInputElement>("input[name='date']")
          ?.value
      ).toBe(newDate);
      expect(
        availabilityRequests.some((url) =>
          new URL(url, "http://localhost").searchParams
            .get("date")
            ?.includes(newDate)
        )
      ).toBe(true);
    });

    const datePickerButton = view.getByRole("button", {
      name: /Reservation date/i,
    });
    await act(async () => fireEvent.click(datePickerButton));
    const dialog = await within(document.body).findByRole("dialog");
    const unavailableDateButton = await getCalendarDateButton(
      dialog,
      unavailableDate
    );
    expect(elementOf(unavailableDateButton, HTMLButtonElement).disabled).toBe(
      true
    );
    const continueButton = view.getByRole("button", { name: "Continue" });
    expect(continueButton.hasAttribute("disabled")).toBe(false);
    expect(
      continueButton.getAttribute("data-reservation-availability-loading")
    ).toBe("true");
    expect(
      view.queryByText(
        m.reservationAvailabilityLoading({}, { locale: "en-US" })
      )
    ).toBeNull();

    await act(async () => {
      resolveNewDateAvailability?.(
        jsonResponse({
          ...availabilityResponse,
          date: newDate,
          unavailableDates: [],
        })
      );
    });
    await act(async () => {
      view.unmount();
    });
  });

  test("keeps checkout enabled during a background refetch of settled selected-date availability", async () => {
    const selectedDate = dateOffsetFromToday(1);
    const searchParams = new URLSearchParams(
      `entryTier=open-space&date=${selectedDate}`
    );
    workspaceUseSearchParams.mockReturnValue(searchParams);
    const selectedDateQueryKey = [
      ...workspaceAvailabilityKeys.availability(
        selectedDateAvailabilityQuery("open-space", selectedDate)
      ),
      null,
    ];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retryDelay: 0 } },
    });
    let selectedDateRequestCount = 0;
    let resolveSelectedDateRefresh: ((response: Response) => void) | undefined;
    stubFetch((request: RequestInfo | URL) => {
      const url = String(request);
      if (!url.startsWith("/api/workspace/availability")) {
        return Promise.reject(new Error(`Unexpected fetch: ${url}`));
      }

      const params = new URL(url, "http://localhost").searchParams;
      const date = params.get("date");
      if (!date) {
        return Promise.resolve(
          jsonResponse({
            ...availabilityResponse,
            date: undefined,
            from: params.get("from"),
            to: params.get("to"),
            unavailableDates: [],
          })
        );
      }
      selectedDateRequestCount += 1;
      if (selectedDateRequestCount > 1) {
        return new Promise<Response>((resolve) => {
          resolveSelectedDateRefresh = resolve;
        });
      }
      return Promise.resolve(
        jsonResponse({
          ...availabilityResponse,
          date,
          from: params.get("from"),
          to: params.get("to"),
          unavailableDates: [],
        })
      );
    });
    getAdvertisedPrices.mockImplementation((requests) =>
      Promise.resolve(advertisedPricesResult(requests))
    );

    const view = renderForm(
      {
        initialValues: {
          ...coworkReservationDefaultValues,
          entryTier: "open-space",
          date: selectedDate,
          name: "Ada Lovelace",
          email: testEmailAddressForAda,
          phone: "+420777777777",
        },
      },
      queryClient
    );
    const continueButton = view.getByRole("button", { name: "Continue" });
    await waitFor(() => {
      expect(queryClient.getQueryData(selectedDateQueryKey)).toBeDefined();
      expect(continueButton.hasAttribute("disabled")).toBe(false);
    });

    let refresh: Promise<void> | undefined;
    await act(async () => {
      refresh = queryClient.refetchQueries({
        queryKey: selectedDateQueryKey,
        exact: true,
      });
      await waitFor(() => expect(resolveSelectedDateRefresh).toBeDefined());
    });
    expect(
      queryClient.isFetching({ queryKey: selectedDateQueryKey, exact: true })
    ).toBe(1);
    expect(continueButton.hasAttribute("disabled")).toBe(false);
    expect(
      continueButton.getAttribute("data-reservation-availability-loading")
    ).toBe("false");
    expect(
      view.queryByText(m.reservationAvailabilityError({}, { locale: "en-US" }))
    ).toBeNull();

    await act(async () => {
      resolveSelectedDateRefresh?.(
        jsonResponse({
          ...availabilityResponse,
          date: selectedDate,
          from: selectedDate,
          to: selectedDate,
          unavailableDates: [],
        })
      );
      await refresh;
    });
    expect(continueButton.hasAttribute("disabled")).toBe(false);
    await act(async () => {
      view.unmount();
    });
  });

  test("does not force a workstation when the selected offer or date is unavailable, or when a bare desk remains available", async () => {
    const cases = [
      {
        name: "every reserved desk configuration is unavailable",
        availability: {
          ...availabilityResponse,
          unavailableCoworkTiers: ["reserved-desk"],
          unavailableMonitorOptions: [...workspaceProductMonitorOptions],
        },
        unavailable: true,
      },
      {
        name: "the whole calendar date is unavailable",
        availability: {
          ...availabilityResponse,
          unavailableDates: ["2099-07-30"],
          unavailableCoworkTiers: ["open-space", "reserved-desk"],
          unavailableMonitorOptions: [...workspaceProductMonitorOptions],
        },
        unavailable: true,
      },
      {
        name: "a bare Reserved Desk remains available",
        availability: availabilityResponse,
        unavailable: false,
      },
    ];

    for (const testCase of cases) {
      stubFetch((request: RequestInfo | URL) => {
        const url = String(request);
        if (!url.startsWith("/api/workspace/availability")) {
          return Promise.reject(new Error(`Unexpected fetch: ${url}`));
        }
        return Promise.resolve(jsonResponse(testCase.availability));
      });

      const view = renderForm({
        initialValues: reservedDeskFormValues(),
      });
      await waitFor(() => {
        expect(
          view
            .getByRole("button", { name: "Continue" })
            .hasAttribute("disabled")
        ).toBe(testCase.unavailable);
      });
      expect(
        view
          .getByRole("switch", { name: "Monitor workstation" })
          .getAttribute("aria-checked")
      ).toBe("false");
      expect(
        view.queryByRole("button", { name: "Why is a workstation required?" })
      ).toBeNull();

      await act(async () => {
        view.unmount();
      });
    }
  });

  test("does not use previous-date availability while the new date is refetching and clears only its own addon after settlement", async () => {
    const initialDate = dateOffsetFromToday(1);
    const newDate = dateOffsetFromToday(2);
    let resolveNewDateAvailability: ((response: Response) => void) | undefined;
    const availabilityRequests: string[] = [];
    stubFetch((request: RequestInfo | URL) => {
      const url = String(request);
      if (!url.startsWith("/api/workspace/availability")) {
        return Promise.reject(new Error(`Unexpected fetch: ${url}`));
      }

      availabilityRequests.push(url);
      const searchParams = new URL(url, "http://localhost").searchParams;
      const date = searchParams.get("date") ?? initialDate;
      const monitorOption = searchParams.get("monitorOption");
      if (date === initialDate) {
        return Promise.resolve(
          jsonResponse({
            ...requiredWorkstationAvailability(date, monitorOption),
            reservedDeskWorkstationRequiredDates: [initialDate, newDate],
          })
        );
      }
      if (date === newDate && monitorOption) {
        return new Promise<Response>((resolve) => {
          resolveNewDateAvailability = resolve;
        });
      }

      return Promise.resolve(
        jsonResponse({
          ...availabilityResponse,
          date,
          unavailableDates: [],
          reservedDeskWorkstationRequiredDates: [],
          unavailableMonitorOptions: [],
        })
      );
    });

    const view = renderForm({
      initialValues: reservedDeskFormValues(initialDate),
    });
    await waitFor(() => {
      expect(
        view.container.querySelector<HTMLInputElement>(
          "input[type='radio'][value='2x32-qhd']"
        )?.checked
      ).toBe(true);
      expect(
        view.getByRole("button", { name: "Continue" }).hasAttribute("disabled")
      ).toBe(false);
    });

    await selectCalendarDate(view, newDate);
    await waitFor(() => {
      expect(
        view.container.querySelector<HTMLInputElement>("input[name='date']")
          ?.value
      ).toBe(newDate);
      expect(
        view
          .getByRole("button", { name: "Continue" })
          .getAttribute("data-reservation-availability-loading")
      ).toBe("true");
    });
    expect(
      view.queryByRole("button", { name: "Why is a workstation required?" })
    ).toBeNull();
    expect(
      view
        .getByRole("switch", { name: "Monitor workstation" })
        .hasAttribute("disabled")
    ).toBe(false);
    expect(
      view
        .getByRole("switch", { name: "Monitor workstation" })
        .getAttribute("aria-checked")
    ).toBe("true");

    await act(async () => {
      resolveNewDateAvailability?.(
        jsonResponse({
          ...availabilityResponse,
          date: newDate,
          unavailableDates: [],
          reservedDeskWorkstationRequiredDates: [],
          unavailableMonitorOptions: [],
        })
      );
    });
    await waitFor(() => {
      expect(
        view
          .getByRole("switch", { name: "Monitor workstation" })
          .getAttribute("aria-checked")
      ).toBe("false");
      expect(
        view.container.querySelector("[data-cowork-monitor-options]")
      ).toBeNull();
      expect(
        view.getByRole("button", { name: "Continue" }).hasAttribute("disabled")
      ).toBe(false);
    });
    expect(
      availabilityRequests.some((url) => url.includes(`date=${newDate}`))
    ).toBe(true);
  });

  test("preserves restored and initial workstation preferences when the requirement clears", async () => {
    const requiredDate = dateOffsetFromToday(1);
    const availableDate = dateOffsetFromToday(2);
    const restoredReservation = {
      kind: "cowork" as const,
      entryTier: "reserved-desk" as const,
      coffee: true,
      date: requiredDate,
      monitorOption: "2x32-qhd" as const,
      name: "Ada Lovelace",
      email: testEmailAddressForAda,
      phone: "+420777777777",
      billing: coworkReservationDefaultValues.billing,
    };
    const cases = [
      {
        props: {
          initialValues: reservedDeskFormValues(requiredDate, "2x32-qhd"),
        },
      },
      { props: { initialReservation: restoredReservation } },
    ];

    for (const { props } of cases) {
      stubFetch((request: RequestInfo | URL) => {
        const url = String(request);
        if (!url.startsWith("/api/workspace/availability")) {
          return Promise.reject(new Error(`Unexpected fetch: ${url}`));
        }

        const searchParams = new URL(url, "http://localhost").searchParams;
        const date = searchParams.get("date") ?? requiredDate;
        if (date === requiredDate) {
          return Promise.resolve(
            jsonResponse(requiredWorkstationAvailability(date, "2x32-qhd"))
          );
        }
        return Promise.resolve(
          jsonResponse({
            ...availabilityResponse,
            date,
            unavailableDates: [],
            reservedDeskWorkstationRequiredDates: [],
            unavailableMonitorOptions: [],
          })
        );
      });

      const view = renderForm(props);
      await waitFor(() => {
        expect(
          view.container.querySelector<HTMLInputElement>(
            "input[type='radio'][value='2x32-qhd']"
          )?.checked
        ).toBe(true);
      });
      await selectCalendarDate(view, availableDate);
      await waitFor(() => {
        expect(
          view.container.querySelector<HTMLInputElement>(
            "input[type='radio'][value='2x32-qhd']"
          )?.checked
        ).toBe(true);
        expect(
          view
            .getByRole("switch", { name: "Monitor workstation" })
            .getAttribute("aria-checked")
        ).toBe("true");
        expect(
          view.queryByRole("button", {
            name: "Why is a workstation required?",
          })
        ).toBeNull();
      });

      await act(async () => {
        view.unmount();
      });
    }
  });

  test("keeps a monitor choice made while the workstation is forced", async () => {
    const requiredDate = dateOffsetFromToday(1);
    const availableDate = dateOffsetFromToday(2);
    stubFetch((request: RequestInfo | URL) => {
      const url = String(request);
      if (!url.startsWith("/api/workspace/availability")) {
        return Promise.reject(new Error(`Unexpected fetch: ${url}`));
      }

      const searchParams = new URL(url, "http://localhost").searchParams;
      const date = searchParams.get("date") ?? requiredDate;
      if (date === requiredDate) {
        return Promise.resolve(
          jsonResponse(
            requiredWorkstationAvailability(
              date,
              searchParams.get("monitorOption")
            )
          )
        );
      }
      return Promise.resolve(
        jsonResponse({
          ...availabilityResponse,
          date,
          unavailableDates: [],
          reservedDeskWorkstationRequiredDates: [],
          unavailableMonitorOptions: [],
        })
      );
    });

    const view = renderForm({
      initialValues: reservedDeskFormValues(requiredDate),
    });
    await waitFor(() => {
      expect(
        view.container.querySelector<HTMLInputElement>(
          "input[type='radio'][value='2x32-qhd']"
        )?.checked
      ).toBe(true);
      expect(
        view
          .getByRole("switch", { name: "Monitor workstation" })
          .hasAttribute("disabled")
      ).toBe(true);
    });

    fireEvent.click(
      elementOf(
        view.container.querySelector("input[type='radio'][value='2x27-4k']"),
        HTMLInputElement
      )
    );
    await waitFor(() => {
      expect(
        view.container.querySelector<HTMLInputElement>(
          "input[type='radio'][value='2x27-4k']"
        )?.checked
      ).toBe(true);
    });
    await selectCalendarDate(view, availableDate);
    await waitFor(() => {
      expect(
        view.container.querySelector<HTMLInputElement>(
          "input[type='radio'][value='2x27-4k']"
        )?.checked
      ).toBe(true);
      expect(
        view
          .getByRole("switch", { name: "Monitor workstation" })
          .getAttribute("aria-checked")
      ).toBe("true");
    });
    await act(async () => {});
    expect(
      view.container.querySelector<HTMLInputElement>(
        "input[type='radio'][value='2x27-4k']"
      )?.checked
    ).toBe(true);
  });

  describe("the workstation switch and its address", () => {
    const requiredDate = dateOffsetFromToday(1);
    const availableDate = dateOffsetFromToday(2);
    let originalHref = "";

    const workstationSwitch = (view: ReturnType<typeof renderForm>) =>
      view.getByRole("switch", { name: "Monitor workstation" });
    const isWorkstationOn = (view: ReturnType<typeof renderForm>) =>
      workstationSwitch(view).getAttribute("aria-checked") === "true";
    const monitorList = (view: ReturnType<typeof renderForm>) =>
      view.container.querySelector("[data-cowork-monitor-options]");
    const linkedParam = (name: string) =>
      new URL(window.location.href).searchParams.get(name);
    const waitForCheckout = (view: ReturnType<typeof renderForm>) =>
      waitFor(() => {
        expect(
          view
            .getByRole("button", { name: "Continue" })
            .hasAttribute("disabled")
        ).toBe(false);
      });
    const submitReservation = async (view: ReturnType<typeof renderForm>) => {
      await waitForCheckout(view);
      await continueAndSubmitReservation(
        elementOf(
          view.getByRole("button", { name: "Continue" }),
          HTMLButtonElement
        )
      );
      await waitFor(() => {
        expect(executeAsync).toHaveBeenCalledTimes(1);
      });
      return firstCheckoutSubmission();
    };

    beforeEach(() => {
      originalHref = window.location.href;
      window.happyDOM.setURL("https://deskohub.test/en-US/reservation/cowork");
      getAdvertisedPrices.mockImplementation((requests) =>
        Promise.resolve(
          advertisedPricesResult(requests, getCoworkAdvertisedPriceResponse)
        )
      );
      stubFetch((request: RequestInfo | URL) => {
        const url = String(request);
        if (!url.startsWith("/api/workspace/availability")) {
          return Promise.reject(new Error(`Unexpected fetch: ${url}`));
        }
        const searchParams = new URL(url, "http://localhost").searchParams;
        const date = searchParams.get("date");
        return Promise.resolve(
          jsonResponse(
            date === requiredDate
              ? requiredWorkstationAvailability(
                  date,
                  searchParams.get("monitorOption")
                )
              : { ...availabilityResponse, date: date ?? undefined }
          )
        );
      });
    });

    afterEach(() => {
      window.happyDOM.setURL(originalHref);
    });

    test("switches off a workstation the form opened with", async () => {
      const view = renderForm({
        initialValues: reservedDeskFormValues(availableDate, "2x27-qhd"),
      });
      await waitForCheckout(view);
      expect(isWorkstationOn(view)).toBe(true);

      await act(async () => fireEvent.click(workstationSwitch(view)));

      expect(isWorkstationOn(view)).toBe(false);
      expect(monitorList(view)).toBeNull();
      expect(linkedParam("monitorOption")).toBe("none");

      await act(async () => fireEvent.click(workstationSwitch(view)));
      expect(isWorkstationOn(view)).toBe(true);
      expect(monitorList(view)).not.toBeNull();

      await act(async () => fireEvent.click(workstationSwitch(view)));
      const submission = await submitReservation(view);
      expect(submission.reservation?.monitorOption).toBeUndefined();
      expect(submission.advertisedPriceToken).toBe(
        "sealed-reserved-desk-advertised-price"
      );
    });

    test("marks a workstation the form added in the address until the customer chooses one", async () => {
      const view = renderForm({
        initialValues: reservedDeskFormValues(requiredDate),
      });
      await waitForCheckout(view);
      expect(linkedParam("monitorOption")).toBe("2x32-qhd");
      expect(linkedParam("workstationOrigin")).toBe("auto-added");

      await act(async () =>
        fireEvent.click(
          elementOf(
            view.container.querySelector(
              "input[type='radio'][value='2x27-4k']"
            ),
            HTMLInputElement
          )
        )
      );

      expect(linkedParam("monitorOption")).toBe("2x27-4k");
      expect(linkedParam("workstationOrigin")).toBeNull();
    });

    test("removes a workstation it added before a reload once the day no longer requires one", async () => {
      window.happyDOM.setURL(
        "https://deskohub.test/en-US/reservation/cowork?workstationOrigin=auto-added"
      );
      const view = renderForm({
        initialValues: reservedDeskFormValues(requiredDate, "2x32-qhd"),
        initialWorkstationAutoAdded: true,
      });
      await waitForCheckout(view);
      expect(isWorkstationOn(view)).toBe(true);
      expect(workstationSwitch(view).hasAttribute("disabled")).toBe(true);

      await selectCalendarDate(view, availableDate);

      await waitFor(() => {
        expect(isWorkstationOn(view)).toBe(false);
        expect(monitorList(view)).toBeNull();
        expect(linkedParam("monitorOption")).toBe("none");
        expect(linkedParam("workstationOrigin")).toBeNull();
      });
      const submission = await submitReservation(view);
      expect(submission.reservation?.monitorOption).toBeUndefined();
      expect(submission.advertisedPriceToken).toBe(
        "sealed-reserved-desk-advertised-price"
      );
    });

    test("keeps the workstation's origin out of the submitted reservation", async () => {
      const view = renderForm({
        initialValues: reservedDeskFormValues(requiredDate),
      });
      await waitForCheckout(view);
      expect(linkedParam("workstationOrigin")).toBe("auto-added");

      const submission = await submitReservation(view);
      expect(submission.reservation?.monitorOption).toBe("2x32-qhd");
      const submitted = JSON.stringify(executeAsync.mock.calls[0]?.[0]);
      expect(submitted).not.toContain("workstationAutoAdded");
      expect(submitted).not.toContain("workstationOrigin");
    });

    test.each([
      ["another monitor", "2x27-4k"],
      ["the monitor the form had added", "2x32-qhd"],
    ] as const)(
      "keeps %s chosen through the site tool after a reload",
      async (_, monitorOption) => {
        const availabilityFetch = globalThis.fetch;
        const endpoint = mockAgentToolEndpoint(({ params }) =>
          agentToolEventStream({
            structuredContent:
              params.name === "get_quote"
                ? {
                    family: "cowork",
                    total: { amount: "530.00", currency: "CZK" },
                    regular_price: { amount: "530.00", currency: "CZK" },
                    quoted_at: "2099-07-29T08:00:00Z",
                    reservation_url: `https://deskohub.test/reservation/cowork?entryTier=reserved-desk&date=${requiredDate}&coffee=true&monitorOption=${monitorOption}`,
                  }
                : {},
          })
        );
        const agentToolFetch = globalThis.fetch;
        globalThis.fetch = Object.assign(
          (...args: Parameters<typeof fetch>) =>
            (String(args[0]) === "/api/mcp"
              ? agentToolFetch
              : availabilityFetch)(...args),
          { preconnect: agentToolFetch.preconnect }
        );
        const modelContext = installFakeModelContext();

        try {
          const view = renderForm({
            checkoutCustomer: { status: "signed-out" },
            initialValues: {
              ...reservedDeskFormValues(requiredDate),
              name: "",
              email: "",
              phone: "",
            },
          });
          await waitForCheckout(view);
          expect(linkedParam("workstationOrigin")).toBe("auto-added");
          act(() => publishQuoteTool(publishedQuoteTool));
          await waitFor(() => {
            expect(modelContext.registered.has("prepare_reservation")).toBe(
              true
            );
          });

          const result = await modelContext
            .getTool("prepare_reservation")
            .execute({
              family: "cowork",
              date: requiredDate,
              tier: "reserved-desk",
              monitor_option: monitorOption,
            });

          expect(result).toMatchObject({
            error: { code: "contact_details_required" },
          });
          await waitFor(() => {
            expect(linkedParam("monitorOption")).toBe(monitorOption);
            expect(linkedParam("workstationOrigin")).toBeNull();
          });
          view.unmount();
        } finally {
          act(() => publishQuoteTool(undefined));
          modelContext.uninstall();
          endpoint.restore();
          globalThis.fetch = availabilityFetch;
        }

        const reloaded = renderForm({
          initialValues: reservedDeskFormValues(requiredDate, monitorOption),
          initialWorkstationAutoAdded: isLinkedWorkstationAutoAdded(
            new URL(window.location.href).searchParams,
            { monitorOption }
          ),
        });
        await waitForCheckout(reloaded);
        await selectCalendarDate(reloaded, availableDate);
        await waitForCheckout(reloaded);

        expect(isWorkstationOn(reloaded)).toBe(true);
        expect(linkedParam("monitorOption")).toBe(monitorOption);
      }
    );
  });

  test("starts the calendar at the Prague workspace date instead of the browser date", async () => {
    const originalTimeZone = process.env.TZ;
    // 22:30 UTC is already the next day in Prague (CEST, UTC+2).
    process.env.TZ = "UTC";
    setSystemTime(new Date("2026-10-09T22:30:00.000Z"));
    try {
      workspaceUseSearchParams.mockReturnValue(new URLSearchParams());
      stubFetch((request: RequestInfo | URL) => {
        const url = String(request);
        if (!url.startsWith("/api/workspace/availability")) {
          return Promise.reject(new Error(`Unexpected fetch: ${url}`));
        }
        const searchParams = new URL(url, "http://localhost").searchParams;
        return Promise.resolve(
          jsonResponse({
            ...availabilityResponse,
            date: undefined,
            from: searchParams.get("from"),
            to: searchParams.get("to"),
          })
        );
      });

      const view = renderForm({
        initialValues: { ...coworkReservationDefaultValues, date: "" },
      });
      await act(async () =>
        fireEvent.click(view.getByRole("button", { name: /Reservation date/i }))
      );
      const dialog = await within(document.body).findByRole("dialog");
      const browserTodayButton = await getCalendarDateButton(
        dialog,
        "2026-10-09"
      );
      const workspaceTodayButton = await getCalendarDateButton(
        dialog,
        "2026-10-10"
      );

      expect(elementOf(browserTodayButton, HTMLButtonElement).disabled).toBe(
        true
      );
      expect(elementOf(workspaceTodayButton, HTMLButtonElement).disabled).toBe(
        false
      );
      await act(async () => {
        view.unmount();
      });
    } finally {
      setSystemTime();
      if (originalTimeZone === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = originalTimeZone;
      }
    }
  });

  describe("CoworkReservationForm overnight stay", () => {
    let availabilityRequests: URLSearchParams[] = [];
    const overnightSwitch = (view: ReturnType<typeof renderForm>) =>
      view.queryByRole("switch", {
        name: m.coworkReservationStayOvernight({}, { locale: "en-US" }),
      });
    const isOvernight = (view: ReturnType<typeof renderForm>) =>
      overnightSwitch(view)?.getAttribute("aria-checked") === "true";
    const toggleOvernight = (view: ReturnType<typeof renderForm>) =>
      act(async () => {
        const toggle = overnightSwitch(view);
        if (!toggle) throw new Error("The overnight switch isn't shown.");
        fireEvent.click(toggle);
      });
    const tierRadio = (
      view: ReturnType<typeof renderForm>,
      tier: "open-space" | "reserved-desk"
    ) =>
      elementOf(
        view.container.querySelector(`input[type='radio'][value='${tier}']`),
        HTMLInputElement
      );
    const overnightTimes = (view: ReturnType<typeof renderForm>) =>
      view.container.querySelector("[data-cowork-overnight-stay-times]");
    const linkedStay = () =>
      new URL(window.location.href).searchParams.get("stay");
    const submitReservation = async (view: ReturnType<typeof renderForm>) => {
      const continueButton = elementOf(
        view.getByRole("button", {
          name: "Continue",
        }),
        HTMLButtonElement
      );
      await waitFor(() => {
        expect(continueButton.hasAttribute("disabled")).toBe(false);
      });
      await continueAndSubmitReservation(continueButton);
      await waitFor(() => {
        expect(executeAsync).toHaveBeenCalledTimes(1);
      });
      const submission = firstCheckoutSubmission();
      return submission.reservation;
    };

    let originalHref = "";

    beforeEach(() => {
      originalHref = window.location.href;
      window.happyDOM.setURL("https://deskohub.test/en-US/reservation/cowork");
      availabilityRequests = [];
      workspaceUseSearchParams.mockReturnValue(new URLSearchParams());
      getAdvertisedPrices.mockImplementation((requests) =>
        Promise.resolve(
          advertisedPricesResult(requests, getCoworkAdvertisedPriceResponse)
        )
      );
      stubFetch((request: RequestInfo | URL) => {
        const url = String(request);
        if (!url.startsWith("/api/workspace/availability")) {
          return Promise.reject(new Error(`Unexpected fetch: ${url}`));
        }
        const searchParams = new URL(url, "http://localhost").searchParams;
        availabilityRequests.push(searchParams);
        return Promise.resolve(
          jsonResponse({
            ...availabilityResponse,
            date: searchParams.get("date") ?? undefined,
            from: searchParams.get("from"),
            to: searchParams.get("to"),
          })
        );
      });
    });

    afterEach(() => {
      window.happyDOM.setURL(originalHref);
    });

    test("offers no stay choice while the overnight release is closed", () => {
      const view = renderForm({
        initialValues: { ...reservedDeskFormValues(), stay: "overnight" },
      });

      expect(overnightSwitch(view)).toBeNull();
      expect(overnightTimes(view)).toBeNull();
    });

    test("offers the stay choice for Open Space and Reserved Desk", async () => {
      const view = renderForm({
        overnightStayOffered: true,
        initialValues: { ...reservedDeskFormValues(), entryTier: "open-space" },
      });
      expect(overnightSwitch(view)).not.toBeNull();

      await act(async () => fireEvent.click(tierRadio(view, "reserved-desk")));

      expect(overnightSwitch(view)).not.toBeNull();
      expect(isOvernight(view)).toBe(false);
      expect(overnightTimes(view)).toBeNull();
    });

    test("an overnight stay asks for its own availability, links it, shows its exact times and submits it", async () => {
      const view = renderForm({
        overnightStayOffered: true,
        initialValues: reservedDeskFormValues(),
      });

      await toggleOvernight(view);

      await waitFor(() => {
        expect(linkedStay()).toBe("overnight");
        expect(
          availabilityRequests.some(
            (params) =>
              params.get("stay") === "overnight" &&
              params.get("date") === "2099-07-30"
          )
        ).toBe(true);
        expect(
          availabilityRequests.some(
            (params) =>
              params.get("stay") === "overnight" && !params.has("date")
          )
        ).toBe(true);
      });
      expect(overnightTimes(view)?.textContent).toContain(
        formatCoworkOvernightStay("2099-07-30", "en-US")
      );

      expect(await submitReservation(view)).toMatchObject({
        entryTier: "reserved-desk",
        date: "2099-07-30",
        stay: "overnight",
      });
    });

    test("switching the overnight stay off drops it from the link, the date line and the order", async () => {
      const view = renderForm({
        overnightStayOffered: true,
        initialValues: { ...reservedDeskFormValues(), stay: "overnight" },
      });
      expect(isOvernight(view)).toBe(true);

      await toggleOvernight(view);

      expect(isOvernight(view)).toBe(false);
      expect(overnightTimes(view)).toBeNull();
      await waitFor(() => {
        expect(linkedStay()).toBeNull();
      });
      expect((await submitReservation(view))?.stay).toBeUndefined();
    });

    test("opens on a linked overnight stay", () => {
      workspaceUseSearchParams.mockReturnValue(
        new URLSearchParams(
          "entryTier=reserved-desk&date=2099-07-30&stay=overnight"
        )
      );

      const view = renderForm({ overnightStayOffered: true });

      expect(isOvernight(view)).toBe(true);
      expect(overnightTimes(view)).not.toBeNull();
    });

    test("an overnight quote prepared through the page's WebMCP tool reaches the submitted order", async () => {
      const { preparePayState } = await import(
        "@/features/reservation/actions/prepare-pay-state"
      );
      const ready = {
        data: {
          status: "ready",
          redirectUrl:
            "/en-US/checkout/pay?payState=sealed-state&orderId=order-1",
          expiresAt: "2099-07-29T08:10:00.000Z",
        },
      } as const;
      const prepared: unknown[] = [];
      // Like next-safe-action, a settled call runs the hook's callbacks first.
      workspaceUseAction.mockImplementation((action, options) => ({
        executeAsync: async (input) => {
          prepared.push(input);
          if (action === preparePayState) {
            act(() => {
              options.onSuccess?.({ ...ready, input });
            });
          }
          return ready;
        },
        isExecuting: false,
        result: {},
      }));
      const availabilityFetch = globalThis.fetch;
      const endpoint = mockAgentToolEndpoint(({ params }) =>
        agentToolEventStream({
          structuredContent:
            params.name === "get_quote"
              ? {
                  family: "cowork",
                  total: { amount: "410.00", currency: "CZK" },
                  regular_price: { amount: "410.00", currency: "CZK" },
                  quoted_at: "2099-07-29T08:00:00Z",
                  reservation_url:
                    "https://deskohub.test/reservation/cowork?entryTier=reserved-desk&date=2099-07-30&coffee=true&monitorOption=none&stay=overnight",
                }
              : {},
        })
      );
      const agentToolFetch = globalThis.fetch;
      globalThis.fetch = Object.assign(
        (...args: Parameters<typeof fetch>) =>
          (String(args[0]) === "/api/mcp" ? agentToolFetch : availabilityFetch)(
            ...args
          ),
        { preconnect: agentToolFetch.preconnect }
      );
      const modelContext = installFakeModelContext();

      try {
        const view = renderForm({
          overnightStayOffered: true,
          checkoutCustomer: {
            status: "linked",
            existingCustomer: {
              contact: {
                name: "Ada Lovelace",
                email: testEmailAddressForAda,
                phone: "+420777777777",
              },
              hasMarketingConsent: false,
              initialMode: "account",
              otherContact: { name: "", email: "", phone: "" },
            },
            replacesTypedContact: false,
          },
          // The page fills a linked account's contact into the form.
          initialValues: {
            ...reservedDeskFormValues(),
            entryTier: "open-space",
          },
        });
        act(() => publishQuoteTool(publishedQuoteTool));
        await waitFor(() => {
          expect(modelContext.registered.has("prepare_reservation")).toBe(true);
        });

        const result = await modelContext
          .getTool("prepare_reservation")
          .execute({
            family: "cowork",
            date: "2099-07-30",
            tier: "reserved-desk",
            stay: "overnight",
          });

        expect(endpoint.requests.at(-1)?.params).toMatchObject({
          name: "get_quote",
          arguments: { stay: "overnight" },
        });
        expect(result).toMatchObject({ status: "ready" });
        expect(isOvernight(view)).toBe(true);
        expect(prepared).toHaveLength(1);
        expect(prepared[0]).toMatchObject({
          reservation: {
            entryTier: "reserved-desk",
            date: "2099-07-30",
            stay: "overnight",
          },
        });
      } finally {
        act(() => publishQuoteTool(undefined));
        modelContext.uninstall();
        endpoint.restore();
        workspaceUseAction.mockReset();
      }
    });

    test("switching to Open Space keeps the overnight stay in the link, the availability and the order", async () => {
      window.history.replaceState(
        null,
        "",
        "/en-US/reservation/cowork?entryTier=reserved-desk&date=2099-07-30&stay=overnight"
      );
      const view = renderForm({
        overnightStayOffered: true,
        initialValues: { ...reservedDeskFormValues(), stay: "overnight" },
      });
      expect(isOvernight(view)).toBe(true);

      await act(async () => fireEvent.click(tierRadio(view, "open-space")));

      expect(isOvernight(view)).toBe(true);
      await waitFor(() => {
        expect(
          new URL(window.location.href).searchParams.get("entryTier")
        ).toBe("open-space");
        expect(
          availabilityRequests.some(
            (params) =>
              params.get("entryTier") === "open-space" &&
              params.get("stay") === "overnight"
          )
        ).toBe(true);
      });
      expect(linkedStay()).toBe("overnight");

      expect(await submitReservation(view)).toMatchObject({
        entryTier: "open-space",
        stay: "overnight",
      });
    });
  });

  describe("CoworkReservationForm phone region", () => {
    beforeEach(() => {
      workspaceUseSearchParams.mockReturnValue(new URLSearchParams());
      stubFetch((request: RequestInfo | URL) => {
        const url = String(request);
        if (url.startsWith("/api/workspace/availability")) {
          return Promise.resolve(jsonResponse(availabilityResponse));
        }
        return Promise.reject(new Error(`Unexpected fetch: ${url}`));
      });
    });

    const submitWithPhone = async (locale: Locale, phone: string) => {
      const view = renderForm({
        locale,
        initialValues: {
          ...coworkReservationDefaultValues,
          entryTier: "open-space",
          date: "2099-07-30",
          name: "Ada Lovelace",
          email: testEmailAddressForAda,
          phone,
        },
      });
      const continueButton = elementOf(
        view.getByRole("button", {
          name: m.checkoutContinueButton({}, { locale }),
        }),
        HTMLButtonElement
      );
      await waitFor(
        () => {
          expect(continueButton.hasAttribute("disabled")).toBe(false);
        },
        { timeout: 5000 }
      );
      await continueAndSubmitReservation(continueButton);
      return view;
    };

    const phoneInput = (view: ReturnType<typeof renderForm>) =>
      view.container.querySelector<HTMLInputElement>('input[name="phone"]');

    test.each([
      ["de-DE", "0151 23456789"],
      ["uk-UA", "050 123 4567"],
      ["cs-CZ", "777 123 456"],
      ["de-DE", "+420 777 123 456"],
    ] as const)("submits a phone typed in %s as %s", async (locale, phone) => {
      await submitWithPhone(locale, phone);

      await waitFor(() => {
        expect(executeAsync).toHaveBeenCalledTimes(1);
      });
      expect(executeAsync.mock.calls[0]?.[0]).toMatchObject({
        locale,
        reservation: { phone },
      });
    });

    test.each([
      ["cs-CZ", "0151 23456789"],
      ["cs-CZ", "050 123 4567"],
    ] as const)("rejects a phone typed in %s as %s", async (locale, phone) => {
      const view = await submitWithPhone(locale, phone);

      await waitFor(() => {
        expect(phoneInput(view)?.getAttribute("aria-invalid")).toBe("true");
      });
      expect(executeAsync).not.toHaveBeenCalled();
    });
  });
});

describe("CoworkReservationFormFallback", () => {
  test("puts each tier's static copy in the page shell without the form's hooks", () => {
    const html = renderToStaticMarkup(
      <CoworkReservationFormFallback locale="cs-CZ" />
    );
    // The shell HTML escapes text the way React writes it.
    const shellText = (text: string) => renderToStaticMarkup(text);

    for (const tier of workspaceCoworkCurrentTiers) {
      expect(html).toContain(
        shellText(getWorkspaceProductTierTitle(tier, "cs-CZ"))
      );
      expect(html).toContain(
        shellText(
          getWorkspaceProductMessage(
            workspaceProductTierCardMessages[tier].description,
            "cs-CZ"
          )
        )
      );
      for (const perk of workspaceProductTierCardMessages[tier].perks) {
        expect(html).toContain(
          shellText(getWorkspaceProductMessage(perk.message, "cs-CZ"))
        );
      }
    }
    expect(html).not.toMatch(
      /data-reservation-type-description|data-reservation-type-perks|data-cowork-tier-showcase|id="cowork-tier-perks-label/
    );
  });
});
