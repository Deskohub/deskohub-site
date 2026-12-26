import { UnstyledButton } from "@/shared/components/ui/unstyled-button";
import "@/shared/polyfills/temporal";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { testEmailAddress } from "@deskohub/test-email";
import type { ComponentProps, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CheckoutStatusViewModel } from "@/features/checkout/backend/checkout";
import {
  type CheckoutStatusKind,
  checkoutStatusKinds,
} from "@/features/checkout/checkout-status-kind";
import { getWorkspaceOfficeProductTitle } from "@/features/checkout/product-catalog.i18n";
import { readContactPrefill } from "@/features/contact/components/contact-page-link";
import { type Locale, m } from "@/features/i18n";
import { InviteeEmail } from "@/features/office/office-people";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { formatReservationDisplayDate } from "@/features/reservation/reservation-date";
import { reservationInviteeIdSchema } from "@/features/reservation-invitees/reservation-invitee";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { workspaceSiteConstants } from "@/shared/utils";
import { formatInstantDateTime } from "@/shared/utils/date-time-format";

const testEmailAddressForAda = testEmailAddress("ada");

registerWorkspaceComponentTestEnv();
const { act, cleanup, fireEvent, render } = await import(
  "@testing-library/react"
);

type CapturedLink = {
  readonly href: string;
  readonly prefetch: boolean | null | undefined;
};

const capturedLinks: CapturedLink[] = [];

mock.module("next/link", () => ({
  default: ({
    children,
    href,
    prefetch,
    ...props
  }: Omit<ComponentProps<"a">, "href"> & {
    readonly children?: ReactNode;
    readonly href: string | URL;
    readonly prefetch?: boolean | null;
  }) => {
    const stringHref = href.toString();
    capturedLinks.push({ href: stringHref, prefetch });
    return (
      <a data-next-link="" href={stringHref} {...props}>
        {children}
      </a>
    );
  },
}));

const { workspaceRouterRefresh, workspaceUseAction } = await import(
  "@/shared/testing/workspace-component-module-mocks"
);
mock.module("@/features/checkout/actions/reopen-payment-page", () => ({
  reopenPaymentPage: mock(),
}));
// The link's dialog has its own tests; here it marks where it's offered.
mock.module(
  "@/features/withdrawal/components/reservation-withdrawal-link",
  () => ({
    ReservationWithdrawalLink: () => (
      <UnstyledButton type="button">
        {m.reservationWithdrawalAction({}, { locale: "en-US" })}
      </UnstyledButton>
    ),
  })
);
mock.module("@/features/checkout/actions/prepare-payment-retry", () => ({
  preparePaymentRetry: mock(),
}));

const { CheckoutStatusPage } = await import("./checkout-status-page");
const { OfficeStatusPeopleList } = await import(
  "@/features/office/components/office-status-people"
);

beforeEach(() => {
  workspaceUseAction.mockReturnValue({
    execute: mock(() => undefined),
    isExecuting: false,
  });
});

type CoworkStatus = Extract<CheckoutStatusViewModel, { kind: "cowork" }>;

const baseStatus = {
  kind: "cowork",
  orderId: workspaceReservationIdSchema.make("reservation-status-page"),
  returnOutcome: "success",
  status: "fulfilled",
  paymentStatus: "paid",
  fulfillmentStatus: "fulfilled",
} satisfies CoworkStatus;

const reconstructedCoworkStatus = {
  ...baseStatus,
  summary: {
    kind: "cowork",
    entryTier: "profi",
    coffee: true,
    monitorOption: "2x27-qhd",
    reservedFrom: Temporal.Instant.from("2026-06-19T22:00:00.000Z"),
    reservedUntil: Temporal.Instant.from("2026-06-20T22:00:00.000Z"),
    price: { value: 55_000, exponent: 2, currency: "CZK" },
  },
} satisfies CoworkStatus;

/** Asserts the missing-address fallback: no address shown or prefilled. */
const expectGuidanceWithoutAddress = (
  view: ReturnType<typeof render>,
  fallbackLead: string,
  supportLabel: string
) => {
  expect(view.getByText(fallbackLead)).toBeTruthy();
  expect(view.queryByText(/ada@example\.test/)).toBeNull();
  const support = view.getByRole("link", { name: supportLabel });
  const contactUrl = new URL(
    support.getAttribute("href") ?? "",
    "https://deskohub.local"
  );
  expect(contactUrl.searchParams.has("email")).toBe(false);
  expect(contactUrl.searchParams.get("name")).toBe("Ada Lovelace");
  expect(
    view.container.querySelector("#checkout-status-reserve-again")
  ).toBeNull();
  expect(
    view.container.querySelector("main ol > li:nth-child(1) > a")
  ).toBeNull();
};

describe("CheckoutStatusPage", () => {
  test("hides payment switching after a reservation is paid or expires", () => {
    const expiredStatus = {
      ...baseStatus,
      status: "expired",
      paymentStatus: "expired",
      fulfillmentStatus: "not_started",
    } as const;
    for (const status of [baseStatus, expiredStatus]) {
      const html = renderToStaticMarkup(
        <CheckoutStatusPage
          locale="en-US"
          paymentMethods={{
            cardAvailable: true,
            continuePaymentAction: mock(async () => ({})),
            expiresAt: "2026-11-20T14:30:00Z",
          }}
          status={status}
        />
      );
      expect(html).not.toContain("Show QR payment");
      expect(html).not.toContain("Continue to card payment");
    }
  });

  test("uses the localized payment support prefill only after the QR wait", () => {
    jest.useFakeTimers({ now: new Date("2026-11-20T14:00:00Z") });
    const expiresAt = "2026-11-20T14:30:00Z";
    const paymentMethods = {
      cardAvailable: true,
      continuePaymentAction: mock(async () => ({})),
      expiresAt,
      qrPayment: {
        accountNumber: "0000000001/0000",
        amount: "CZK 450.50",
        deadline: "Nov 20, 2026, 3:30 PM",
        expiresAt,
        qrCodeSource: "data:image/png;base64,iVBORw0KGgo=",
        variableSymbol: "0012345678",
      },
    };
    const pendingStatus = {
      ...baseStatus,
      status: "payment_pending_delayed",
      paymentStatus: "pending",
      fulfillmentStatus: "not_started",
      supportContactPrefill: {
        name: "Ada Lovelace",
        email: testEmailAddressForAda,
      },
    } as const;
    const view = render(
      <CheckoutStatusPage
        locale="en-US"
        paymentMethods={paymentMethods}
        status={pendingStatus}
      />
    );
    const paymentSent = view.getByRole("button", { name: "Payment sent" });
    expect(
      view.queryByRole("link", { name: "Send support request" })
    ).toBeNull();
    expect(view.queryByRole("link", { name: "Contact support" })).toBeNull();
    fireEvent.click(paymentSent);
    expect(view.getByRole("timer").textContent).toBe("1:00");
    view.unmount();

    jest.setSystemTime(new Date("2026-11-20T14:06:00Z"));
    const restored = render(
      <CheckoutStatusPage
        locale="en-US"
        paymentMethods={paymentMethods}
        status={pendingStatus}
      />
    );
    expect(restored.queryByRole("timer")).toBeNull();
    expect(
      restored.getByText(
        "We’ll keep checking until your reservation hold ends at Nov 20, 2026, 3:30 PM."
      )
    ).toBeTruthy();
    expect(
      restored.getByText(
        "If your bank shows the transfer went through, please don’t pay again."
      )
    ).toBeTruthy();
    const link = restored.getByRole("link", { name: "Contact support" });
    const href = new URL(
      link.getAttribute("href") ?? "",
      "https://deskohub.local"
    );
    expect(href.pathname).toBe("/en-US/contact");
    expect(readContactPrefill(href.searchParams)).toEqual({
      ...pendingStatus.supportContactPrefill,
      message: m.checkoutStatusPaymentPendingContactMessage(
        {
          reservationDetails: m.checkoutStatusContactOrderReference(
            { orderId: baseStatus.orderId },
            { locale: "en-US" }
          ),
        },
        { locale: "en-US" }
      ),
    });

    const announcement = restored.container.querySelector(
      "output[aria-live=polite]"
    );
    restored.rerender(
      <CheckoutStatusPage
        locale="en-US"
        paymentMethods={paymentMethods}
        status={baseStatus}
      />
    );
    expect(
      restored.container.querySelector("output[aria-live=polite]") ===
        announcement
    ).toBe(true);
    expect(announcement?.textContent).toBe(
      "Payment status: Your reservation is confirmed."
    );
    expect(
      restored.queryByRole("link", { name: "Contact support" })
    ).toBeNull();
    expect(restored.queryByText("Show transfer details")).toBeNull();

    restored.rerender(
      <CheckoutStatusPage
        locale="en-US"
        paymentMethods={paymentMethods}
        presentation="modal"
        status={pendingStatus}
      />
    );
    expect(
      restored.queryByRole("link", { name: "Contact support" })
    ).toBeNull();
    expect(
      restored.getByRole("link", { name: "Send support request" })
    ).toBeTruthy();
  });

  beforeAll(() => {
    registerWorkspaceComponentTestEnv();
  });

  beforeEach(() => {
    capturedLinks.length = 0;
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    jest.useRealTimers();
  });

  afterAll(async () => {
    await unregisterWorkspaceComponentTestEnv();
  });

  test.each(["page", "modal"] as const)(
    "offers the confirmed booking as one iCalendar event in %s",
    async (presentation) => {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          presentation={presentation}
          status={reconstructedCoworkStatus}
        />
      );
      const create = spyOn(URL, "createObjectURL").mockReturnValue(
        "blob:calendar"
      );
      const click = spyOn(
        window.HTMLAnchorElement.prototype,
        "click"
      ).mockImplementation(() => {});
      try {
        fireEvent.click(
          view.getByRole("button", {
            name: m.checkoutStatusAddToCalendar({}, { locale: "en-US" }),
          })
        );
        expect(click).toHaveBeenCalledTimes(1);
        const file = create.mock.calls[0]?.[0];
        if (!(file instanceof Blob)) throw new Error("Missing calendar file");
        const event = await file.text();
        expect(event).toContain("DTSTART:20260619T220000Z");
        expect(event).toContain("DTEND:20260620T220000Z");
        expect(event).toContain("SUMMARY:Profi Workstation");
      } finally {
        create.mockRestore();
        click.mockRestore();
      }
    }
  );

  test("renders reconstructed reservation summary rows", () => {
    const view = render(
      <CheckoutStatusPage locale="en-US" status={reconstructedCoworkStatus} />
    );

    expect(view.getByText("Profi Workstation")).toBeDefined();
    expect(view.getByText("Saturday, June 20, 2026")).toBeDefined();
    expect(view.getByText("2x 27″ QHD")).toBeDefined();
    expect(view.getByText("CZK 550")).toBeDefined();
    // A retired desk type can't be booked again, so the link starts afresh.
    expect(
      view
        .getByRole("link", { name: "Start a new reservation" })
        .getAttribute("href")
    ).toBe("/en-US/reservation/cowork");
    expect(
      view.queryByText(m.checkoutStatusMissingSummary({}, { locale: "en-US" }))
    ).toBeNull();
  });

  test.each(["page", "modal"] as const)(
    "shows the assigned table without a seating map in %s presentation",
    (presentation) => {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          presentation={presentation}
          status={{
            ...reconstructedCoworkStatus,
            table: { mode: "assigned", name: "12" },
          }}
        />
      );

      const label = view.getByText("Table", { selector: "dt" });
      expect(label.nextElementSibling?.textContent).toBe("12");
      expect(view.queryByText("Your reserved table")).toBeNull();
    }
  );

  test.each([
    ["en-US", "Tables"],
    ["cs-CZ", "Stoly"],
  ] as const)("shows shared Open Space tables in %s", (locale, label) => {
    const view = render(
      <CheckoutStatusPage
        locale={locale}
        status={{
          ...baseStatus,
          summary: {
            reservedFrom: Temporal.Instant.from("2026-06-19T22:00:00Z"),
            reservedUntil: Temporal.Instant.from("2026-06-20T22:00:00Z"),
            price: { value: 55_000, exponent: 2, currency: "CZK" },
            kind: "cowork",
            entryTier: "open-space",
            coffee: false,
          },
          table: { mode: "shared", name: "1–3, 5" },
        }}
      />
    );

    expect(
      view.getByText(label, { selector: "dt" }).nextElementSibling?.textContent
    ).toBe("1–3, 5");
    expect(
      view.queryByText(locale === "en-US" ? "Table" : "Stůl", {
        selector: "dt",
      })
    ).toBeNull();
  });

  test("keeps reservation access outside the payment status page", () => {
    const view = render(
      <CheckoutStatusPage locale="en-US" status={baseStatus} />
    );

    expect(
      view.container.querySelector("[data-reservation-access]")
    ).toBeNull();
    expect(
      view.container.querySelector("[data-reservation-access-code]")
    ).toBeNull();
  });

  test("reads a withdrawn reservation as cancelled, without PIN or withdrawal", () => {
    const withdrawalLinks = (view: ReturnType<typeof render>) =>
      view.queryAllByRole("button", {
        name: m.reservationWithdrawalAction({}, { locale: "en-US" }),
      });
    const offered = render(
      <CheckoutStatusPage
        locale="en-US"
        status={reconstructedCoworkStatus}
        withdrawal={{ status: "offered" }}
      />
    );
    expect(withdrawalLinks(offered).length).toBeGreaterThan(0);
    cleanup();

    const withdrawn = render(
      <CheckoutStatusPage
        locale="en-US"
        status={reconstructedCoworkStatus}
        withdrawal={{
          status: "withdrawn",
          refundAmount: { value: 40_000, exponent: 2, currency: "CZK" },
        }}
      />
    );

    expect(
      withdrawn.getByRole("heading", {
        name: m.checkoutStatusWithdrawnTitle({}, { locale: "en-US" }),
      })
    ).toBeDefined();
    expect(withdrawalLinks(withdrawn)).toEqual([]);
    expect(
      withdrawn.queryByRole("button", {
        name: m.checkoutStatusAddToCalendar({}, { locale: "en-US" }),
      })
    ).toBeNull();
    expect(
      withdrawn.queryByRole("link", {
        name: m.reservationShowPinCode({}, { locale: "en-US" }),
      })
    ).toBeNull();
  });

  test("renders fulfilled modal content without the page shell or page CTAs", () => {
    const view = render(
      <CheckoutStatusPage
        locale="en-US"
        presentation="modal"
        status={reconstructedCoworkStatus}
      />
    );

    expect(view.container.querySelector("main")).toBeNull();
    expect(view.container.querySelector("ol")).toBeNull();
    expect(view.getByText("Reservation summary")).toBeDefined();
    expect(view.getByText("reservation-status-page")).toBeDefined();
    expect(view.getByText("Profi Workstation")).toBeDefined();
    expect(
      view.getByRole("link", {
        name: m.reservationShowPinCode({}, { locale: "en-US" }),
      })
    ).toBeDefined();
    expect(
      view.container.querySelector(
        '#checkout-status-access[href="/en-US/reservation/access/reservation-status-page"]'
      )
    ).not.toBeNull();
    expect(
      view.container.querySelector("#checkout-status-reserve-again")
    ).toBeNull();
    expect(view.queryByRole("link", { name: "Back home" })).toBeNull();
    expect(view.container.querySelector('a[href="/en-US"]')).toBeNull();
  });

  test("shows a review account's sandbox order without an access code", () => {
    for (const presentation of ["page", "modal"] as const) {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          presentation={presentation}
          status={{ ...reconstructedCoworkStatus, reviewSandbox: true }}
        />
      );

      expect(
        view.container.querySelector("#checkout-status-review-sandbox")
      ).not.toBeNull();
      expect(
        view.container.querySelector("#checkout-status-access")
      ).toBeNull();
      view.unmount();
    }
  });

  test("keeps support in a failed modal without reservation CTAs", () => {
    const view = render(
      <CheckoutStatusPage
        locale="en-US"
        presentation="modal"
        status={{
          ...baseStatus,
          status: "fulfillment_failed",
          fulfillmentStatus: "failed",
        }}
      />
    );

    expect(
      view.getByRole("link", { name: "Send support request" })
    ).toBeDefined();
    expect(
      view.container.querySelector("#checkout-status-reserve-again")
    ).toBeNull();
    expect(view.queryByRole("link", { name: "Back home" })).toBeNull();
  });

  test("omits modal CTAs for not-found and pending states", () => {
    const statuses: CheckoutStatusViewModel[] = [
      {
        orderId: workspaceReservationIdSchema.make("not-found-modal"),
        returnOutcome: "unknown",
        status: "not_found",
      },
      {
        ...baseStatus,
        orderId: workspaceReservationIdSchema.make("pending-modal"),
        status: "pending",
        paymentStatus: "pending",
        fulfillmentStatus: "not_started",
      },
    ];

    for (const status of statuses) {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          presentation="modal"
          status={status}
        />
      );

      expect(
        view.container.querySelector("#checkout-status-reserve-again")
      ).toBeNull();
      expect(view.queryByRole("link", { name: "Back home" })).toBeNull();
      expect(
        view.queryByRole("link", { name: "Send support request" })
      ).toBeNull();
      cleanup();
    }
  });

  test("tells the customer a late payment will be refunded instead of awaiting confirmation", () => {
    const view = render(
      <CheckoutStatusPage
        locale="en-US"
        status={{
          ...reconstructedCoworkStatus,
          status: "late_payment_refund",
          paymentStatus: "paid",
          fulfillmentStatus: "not_started",
        }}
      />
    );

    expect(
      view.getByRole("heading", { name: "We will refund your payment." })
    ).toBeTruthy();
    expect(
      view.getByText(
        "Your payment arrived after the reservation was no longer available, so we could not confirm it and will refund the payment. Start a new reservation if you still want to book."
      )
    ).toBeTruthy();
    expect(
      view.queryByText("Payment received. We're finishing your reservation.")
    ).toBeNull();
    expect(view.container.querySelector("#checkout-status-access")).toBeNull();
    expect(
      view.container.querySelector("#checkout-status-reserve-again")
    ).not.toBeNull();
  });

  test("explains a late payment that is still being checked or needs review", () => {
    const cases = [
      {
        status: "late_payment_checking",
        title: "We are checking your reservation.",
        lead: "Your payment arrived after the reservation hold expired, so we are checking that the space is still available. Keep this page open; it will update automatically.",
      },
      {
        status: "late_payment_review",
        title: "We are reviewing your reservation.",
        lead: "Your payment arrived after the reservation hold expired, and we need to check your reservation manually. Please contact us so we can confirm the reservation or refund the payment.",
      },
    ] as const;

    for (const { lead, status, title } of cases) {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          status={{
            ...baseStatus,
            status,
            paymentStatus: "expired",
            fulfillmentStatus: "not_started",
          }}
        />
      );

      expect(view.getByRole("heading", { name: title })).toBeTruthy();
      expect(view.getByText(lead)).toBeTruthy();
      expect(
        view.container.querySelector("#checkout-status-access")
      ).toBeNull();
      cleanup();
    }
  });

  test("uses soft navigation for access only in modal presentation", () => {
    const accessHref = "/en-US/reservation/access/reservation-status-page";
    const modalView = render(
      <CheckoutStatusPage
        locale="en-US"
        presentation="modal"
        status={baseStatus}
      />
    );

    expect(
      modalView
        .getByRole("link", {
          name: m.reservationShowPinCode({}, { locale: "en-US" }),
        })
        .getAttribute("href")
    ).toBe(accessHref);
    expect(capturedLinks).toContainEqual({
      href: accessHref,
      prefetch: false,
    });
    cleanup();
    capturedLinks.length = 0;

    const canonicalView = render(
      <CheckoutStatusPage locale="en-US" status={baseStatus} />
    );

    expect(
      canonicalView
        .getByRole("link", {
          name: m.reservationShowPinCode({}, { locale: "en-US" }),
        })
        .getAttribute("href")
    ).toBe(accessHref);
    expect(capturedLinks.some(({ href }) => href === accessHref)).toBe(false);
    expect(
      canonicalView
        .getByRole("link", {
          name: m.reservationShowPinCode({}, { locale: "en-US" }),
        })
        .getAttribute("data-next-link")
    ).toBeNull();
  });

  test("keeps the generic meeting-room start when the booked time matches no length", () => {
    const view = render(
      <CheckoutStatusPage
        locale="en-US"
        status={{
          ...baseStatus,
          kind: "meeting-room",
          summary: {
            kind: "meeting-room",
            reservedFrom: Temporal.Instant.from("2026-06-20T07:00:00.000Z"),
            reservedUntil: Temporal.Instant.from("2026-06-20T10:00:00.000Z"),
            price: { value: 155_000, exponent: 2, currency: "CZK" },
          },
        }}
      />
    );

    expect(view.getByText("Meeting Room")).toBeDefined();
    expect(view.getByText("Saturday, June 20, 2026")).toBeDefined();
    expect(view.getByText(/9:00 AM.*12:00 PM/)).toBeDefined();
    expect(view.getByText("CZK 1,550")).toBeDefined();
    expect(
      view
        .getByRole("link", { name: "Start a new reservation" })
        .getAttribute("href")
    ).toBe("/en-US/reservation/meeting-room");
  });

  test("presents midnight-to-midnight meeting-room reservations as whole day", () => {
    const view = render(
      <CheckoutStatusPage
        locale="en-US"
        status={{
          ...baseStatus,
          kind: "meeting-room",
          summary: {
            kind: "meeting-room",
            reservedFrom: Temporal.Instant.from("2026-03-28T23:00:00Z"),
            reservedUntil: Temporal.Instant.from("2026-03-29T22:00:00Z"),
            price: { value: 232_000, exponent: 2, currency: "CZK" },
          },
        }}
      />
    );

    expect(view.getByText("whole day")).toBeDefined();
    expect(view.queryByText(/12:00 AM/)).toBeNull();
    expect(view.getByText("CZK 2,320")).toBeDefined();
  });

  describe("books the reservation again", () => {
    const repeatSearchParams = (
      status: Partial<typeof baseStatus> &
        Pick<CheckoutStatusViewModel & { status: "fulfilled" }, "summary">
    ) => {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          status={{ ...baseStatus, ...status }}
        />
      );
      const href = view.container
        .querySelector("#checkout-status-reserve-again")
        ?.getAttribute("href");
      return Object.fromEntries(
        new URL(href ?? "", "https://deskohub.local").searchParams
      );
    };
    const price = { value: 55_000, exponent: 2, currency: "CZK" };

    test("with a meeting room's length", () => {
      expect(
        repeatSearchParams({
          kind: "meeting-room",
          summary: {
            kind: "meeting-room",
            duration: { unit: "hour", amount: 4 },
            reservedFrom: Temporal.Instant.from("2026-06-12T08:00:00Z"),
            reservedUntil: Temporal.Instant.from("2026-06-12T12:00:00Z"),
            price,
          },
        })
      ).toEqual({ duration: "hour:4" });
    });

    test("with a meeting room's length worked out from its time when none is stored", () => {
      expect(
        repeatSearchParams({
          kind: "meeting-room",
          summary: {
            kind: "meeting-room",
            reservedFrom: Temporal.Instant.from("2026-06-12T08:00:00Z"),
            reservedUntil: Temporal.Instant.from("2026-06-12T12:00:00Z"),
            price,
          },
        })
      ).toEqual({ duration: "hour:4" });
    });

    test("with a desk's overnight stay and without a workstation it didn't have", () => {
      expect(
        repeatSearchParams({
          summary: {
            kind: "cowork",
            entryTier: "reserved-desk",
            coffee: true,
            reservedFrom: Temporal.Instant.from("2026-06-12T10:00:00Z"),
            reservedUntil: Temporal.Instant.from("2026-06-13T10:00:00Z"),
            price,
          },
        })
      ).toEqual({
        entryTier: "reserved-desk",
        coffee: "true",
        monitorOption: "none",
        stay: "overnight",
      });
    });
  });

  test("renders office dates and seats and links to its entry point", () => {
    const view = render(
      <CheckoutStatusPage
        locale="en-US"
        status={{
          ...baseStatus,
          kind: "office",
          summary: {
            kind: "office",
            reservedFrom: Temporal.Instant.from("2026-06-11T22:00:00Z"),
            reservedUntil: Temporal.Instant.from("2026-06-14T22:00:00Z"),
            seats: 3,
            price: { value: 442_500, exponent: 2, currency: "CZK" },
          },
        }}
      />
    );

    expect(view.getByText("Private office")).toBeDefined();
    expect(
      view.getByText("Friday, June 12 – Sunday, June 14, 2026")
    ).toBeDefined();
    expect(view.getByText("Seats").parentElement?.textContent).toBe("Seats3");
    expect(view.getByText("CZK 4,425")).toBeDefined();
    expect(
      view.getByRole("link", { name: "Book again" }).getAttribute("href")
    ).toBe("/en-US/reservation/office?dayCount=3&seats=3");
  });

  test.each([
    { resendable: true, withdrawn: false },
    { resendable: false, withdrawn: false },
    { resendable: true, withdrawn: true },
  ])(
    "shows office people without a summary (resendable $resendable, withdrawn $withdrawn)",
    ({ resendable, withdrawn }) => {
      const email = InviteeEmail.make(testEmailAddress("office-status-guest"));
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          resendInvitation={async () => ({ status: "failed" })}
          withdrawal={
            withdrawn
              ? {
                  status: "withdrawn",
                  refundAmount: { value: 40_000, exponent: 2, currency: "CZK" },
                }
              : undefined
          }
          status={{
            ...baseStatus,
            kind: "office",
            status: resendable ? "fulfilled" : "reservation_cancelled",
            supportContactPrefill: {
              name: "Alex Sample",
              email: testEmailAddressForAda,
            },
            people: {
              contactAttends: false,
              invitees: [
                {
                  id: reservationInviteeIdSchema.make("office-guest"),
                  email,
                  invitationSentAt: null,
                },
              ],
              resendable,
            },
          }}
        />
      );
      const people = view.container.querySelector(
        "[data-office-status-people]"
      );
      expect(people?.textContent).toContain(email);
      const href = people?.querySelector("a")?.getAttribute("href");
      if (!href) throw new Error("Expected the change-request link");
      const { searchParams } = new URL(href, "https://deskohub.test");
      expect(searchParams.get("name")).toBe("Alex Sample");
      expect(searchParams.get("email")).toBe(testEmailAddressForAda);
      expect(searchParams.get("message")).toContain(baseStatus.orderId);
      expect(
        Boolean(
          view.queryByRole("button", {
            name: m.checkoutStatusPeopleResendLabel(
              { email },
              { locale: "en-US" }
            ),
          })
        )
      ).toBe(resendable && !withdrawn);
    }
  );

  test("lists who is coming to an office and sends an invitation again", async () => {
    const reservedFrom = Temporal.Instant.from("2026-11-17T23:00:00Z");
    const jana = InviteeEmail.make(testEmailAddress("office-guest-jana"));
    const petr = InviteeEmail.make(testEmailAddress("office-guest-petr"));
    const resendInvitation = mock(async () => ({
      status: "sent" as const,
      resendAvailableAt: Temporal.Now.instant().add({ seconds: 60 }).toString(),
    }));
    const view = render(
      <CheckoutStatusPage
        addInvitees={mock(async () => ({ status: "added" as const, added: 1 }))}
        locale="en-US"
        resendInvitation={resendInvitation}
        status={{
          ...baseStatus,
          kind: "office",
          supportContactPrefill: {
            name: "Alex Sample",
            email: testEmailAddressForAda,
          },
          summary: {
            kind: "office",
            reservedFrom,
            reservedUntil: Temporal.Instant.from("2026-11-18T23:00:00Z"),
            seats: 2,
            price: { value: 116_000, exponent: 2, currency: "CZK" },
          },
          people: {
            contactAttends: true,
            invitees: [
              {
                id: reservationInviteeIdSchema.make("invitee-jana"),
                email: jana,
                invitationSentAt: reservedFrom,
              },
              {
                id: reservationInviteeIdSchema.make("invitee-petr"),
                email: petr,
                invitationSentAt: reservedFrom,
                resendAvailableAt: Temporal.Now.instant().add({ seconds: 60 }),
              },
            ],
            resendable: true,
          },
        }}
      />
    );

    const people = view.container.querySelector("[data-office-status-people]");
    expect(view.queryByRole("button", { name: "Add invitee" })).toBeNull();
    expect(people?.textContent).toContain(
      m.checkoutStatusPeopleContact(
        { name: "Alex Sample" },
        { locale: "en-US" }
      )
    );
    expect(people?.textContent).toContain(jana);
    expect(
      view.getByRole("button", {
        name: m.checkoutStatusPeopleResendLabel(
          { email: petr },
          { locale: "en-US" }
        ),
      })
    ).toHaveProperty("disabled", true);
    expect(
      view.queryByText(
        m.checkoutStatusSummarySeatsLabel({}, { locale: "en-US" })
      )
    ).toBeNull();

    const changeLink = people?.querySelector("a");
    const changeHref = new URL(
      changeLink?.getAttribute("href") ?? "",
      "https://x.test"
    );
    expect(changeHref.pathname).toBe("/en-US/contact");
    expect(readContactPrefill(changeHref.searchParams)).toEqual({
      name: "Alex Sample",
      email: testEmailAddressForAda,
      phone: undefined,
      message: m.checkoutStatusPeopleChangeMessage(
        {
          reservationDetails: [
            m.checkoutStatusContactOrderReference(
              { orderId: baseStatus.orderId },
              { locale: "en-US" }
            ),
            m.checkoutStatusContactReservation(
              {
                reservation: getWorkspaceOfficeProductTitle("en-US"),
                date: formatReservationDisplayDate(reservedFrom, "en-US"),
              },
              { locale: "en-US" }
            ),
          ].join("\n"),
        },
        { locale: "en-US" }
      ),
    });

    await act(async () => {
      fireEvent.click(
        view.getByRole("button", {
          name: m.checkoutStatusPeopleResendLabel(
            { email: jana },
            { locale: "en-US" }
          ),
        })
      );
    });
    expect(resendInvitation).toHaveBeenCalledWith({
      orderId: baseStatus.orderId,
      inviteeId: "invitee-jana",
    });
    expect(
      view.getByText(m.checkoutStatusPeopleSent({}, { locale: "en-US" }))
    ).toBeDefined();
    expect(
      view
        .getByText(
          m.checkoutStatusPeopleSentAnnouncement(
            { email: jana },
            { locale: "en-US" }
          )
        )
        .getAttribute("role")
    ).toBe("status");
  });

  test.each(["failed", "no answer"] as const)(
    "doesn't claim an invitation was or wasn't sent again after an unclear answer (%s)",
    async (answer) => {
      const email = InviteeEmail.make(testEmailAddress("office-guest-jana"));
      const view = render(
        <OfficeStatusPeopleList
          locale="en-US"
          orderId={baseStatus.orderId}
          people={{
            contactAttends: false,
            invitees: [{ id: "invitee-jana", email }],
          }}
          resendInvitation={async () => {
            if (answer === "no answer") throw new Error("Synthetic outage");
            return { status: "failed" };
          }}
        />
      );
      const button = view.getByRole("button", {
        name: m.checkoutStatusPeopleResendLabel({ email }, { locale: "en-US" }),
      });

      await act(async () => {
        fireEvent.click(button);
      });

      expect(view.getByRole("alert").textContent).toBe(
        m.checkoutStatusPeopleResendUnconfirmed({ email }, { locale: "en-US" })
      );
      expect(button).toHaveProperty("disabled", false);
    }
  );

  describe("confirmed Team Table invitees", () => {
    const reservedFrom = Temporal.Instant.from("2026-11-18T08:15:00Z");
    const reservedUntil = Temporal.Instant.from("2026-11-18T09:45:00Z");
    const status = {
      ...baseStatus,
      kind: "table",
      table: { mode: "assigned", name: "Open Space 4" },
      summary: {
        kind: "table",
        reservedFrom,
        reservedUntil,
        seats: 2,
        durationMinutes: 90,
        price: { value: 18_000, exponent: 2, currency: "CZK" },
      },
      people: { contactAttends: true, invitees: [], resendable: true },
    } as const satisfies CheckoutStatusViewModel;

    test("adds one invitee in place, refreshes the list and preserves feedback when full", async () => {
      const email = InviteeEmail.make(testEmailAddress("team-table-guest"));
      const addInvitees = mock(async () => ({
        status: "added" as const,
        added: 1,
      }));
      workspaceRouterRefresh.mockClear();
      const view = render(
        <CheckoutStatusPage
          addInvitees={addInvitees}
          locale="en-US"
          status={{ ...status, inviteeAdditionEndsAt: reservedUntil }}
        />
      );

      expect(view.getByText("Reserved table")).toBeDefined();
      expect(view.getByText("Open Space 4")).toBeDefined();
      expect(view.getByText(/Nov 18, 2026.*9:15.*10:45/)).toBeDefined();
      expect(
        view.getByText(
          m.checkoutStatusTableInviteeRemovalNote({}, { locale: "en-US" })
        )
      ).toBeDefined();

      const form = view.getByRole("form", { name: "Add invitee" });
      const input = view.getByRole("textbox", { name: "Email address" });
      await act(async () => {
        fireEvent.input(input, { target: { value: "invalid" } });
        fireEvent.submit(form);
      });
      expect(addInvitees).not.toHaveBeenCalled();
      expect(view.getByRole("alert").textContent).toBe(
        "Enter a full email address."
      );
      await act(async () => {
        fireEvent.input(input, { target: { value: email } });
        fireEvent.submit(form);
      });
      expect(addInvitees).toHaveBeenCalledWith({
        orderId: status.orderId,
        emails: [email],
      });
      expect(workspaceRouterRefresh).toHaveBeenCalledTimes(1);
      expect(input).toHaveProperty("value", "");

      view.rerender(
        <CheckoutStatusPage
          addInvitees={addInvitees}
          locale="en-US"
          status={{
            ...status,
            people: {
              ...status.people,
              invitees: [
                {
                  id: reservationInviteeIdSchema.make("team-table-guest"),
                  email,
                  invitationSentAt: null,
                },
              ],
            },
          }}
        />
      );
      expect(view.getByText(email)).toBeDefined();
      expect(
        view.getByText(`${email} was added to the reservation.`)
      ).toBeDefined();
      expect(view.queryByRole("button", { name: "Add invitee" })).toBeNull();
      expect(view.queryByRole("button", { name: /remove/i })).toBeNull();
    });

    test("keeps the list read-only after the booking ends", () => {
      const view = render(
        <CheckoutStatusPage
          addInvitees={mock()}
          locale="en-US"
          status={status}
        />
      );
      expect(view.getByText("Who is coming")).toBeDefined();
      expect(view.queryByRole("form", { name: "Add invitee" })).toBeNull();
    });

    test("keeps the address so a booker can recover from a refused submission", async () => {
      const email = testEmailAddress("team-table-duplicate");
      const addInvitees = mock(async () => ({
        status: "refused" as const,
        reason: "duplicate" as const,
      }));
      const view = render(
        <CheckoutStatusPage
          addInvitees={addInvitees}
          locale="en-US"
          status={{ ...status, inviteeAdditionEndsAt: reservedUntil }}
        />
      );
      const form = view.getByRole("form", { name: "Add invitee" });
      const input = view.getByRole("textbox", { name: "Email address" });
      await act(async () => {
        fireEvent.input(input, { target: { value: email } });
        fireEvent.submit(form);
      });
      expect(view.getByRole("alert").textContent).toBe(
        "This email is already on the list."
      );
      expect(input).toHaveProperty("value", email);
    });
  });

  test("links the completed order step to the cowork repeat start as a raw document anchor", () => {
    const view = render(
      <CheckoutStatusPage
        locale="en-US"
        status={{
          ...reconstructedCoworkStatus,
          summary: {
            ...reconstructedCoworkStatus.summary,
            entryTier: "reserved-desk",
          },
        }}
      />
    );

    const ctaHref = view.container
      .querySelector("#checkout-status-reserve-again")
      ?.getAttribute("href");
    const completedOrderStep = view.container.querySelector(
      "main ol > li:nth-child(1) > a"
    );
    expect(completedOrderStep).not.toBeNull();
    expect(completedOrderStep?.getAttribute("href")).toBe(ctaHref);
    expect(completedOrderStep?.getAttribute("data-next-link")).toBeNull();
    const stepHref = completedOrderStep?.getAttribute("href");
    expect(capturedLinks.some(({ href }) => href === stepHref)).toBe(false);

    const url = new URL(stepHref ?? "", "https://deskohub.local");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      entryTier: "reserved-desk",
      coffee: "true",
      monitorOption: "2x27-qhd",
    });
  });

  test("links the completed order step to the generic start for non-fulfilled status as a raw document anchor", () => {
    const view = render(
      <CheckoutStatusPage
        locale="en-US"
        status={{
          ...baseStatus,
          status: "payment_failed",
          paymentStatus: "failed",
          fulfillmentStatus: "not_started",
          summary: {
            kind: "cowork",
            entryTier: "profi",
            coffee: true,
            monitorOption: "2x27-qhd",
            reservedFrom: Temporal.Instant.from("2026-06-19T22:00:00Z"),
            reservedUntil: Temporal.Instant.from("2026-06-20T22:00:00Z"),
            price: { value: 55_000, exponent: 2, currency: "CZK" },
          },
        }}
      />
    );

    // Paying the same order again leads; the new reservation is its
    // fallback, which the completed order step links to.
    expect(
      view.container.querySelector("#checkout-status-try-payment-again")
    ).not.toBeNull();
    const completedOrderStep = view.container.querySelector(
      "main ol > li:nth-child(1) > a"
    );
    expect(completedOrderStep).not.toBeNull();
    expect(completedOrderStep?.getAttribute("href")).toBe(
      "/en-US/reservation/cowork"
    );
    expect(completedOrderStep?.getAttribute("data-next-link")).toBeNull();
    const stepHref = completedOrderStep?.getAttribute("href");
    expect(capturedLinks.some(({ href }) => href === stepHref)).toBe(false);

    const url = new URL(stepHref ?? "", "https://deskohub.local");
    expect(url.search).toBe("");
  });

  test("propagates only allowlisted booking shape", () => {
    const internalOrderFields = {
      providerOrderId: "provider-order-id",
      paymentAttemptId: "payment-attempt-id",
      discountCode: "SECRET-DISCOUNT",
      accessCode: "123456",
      billing: {
        companyName: "Sensitive Invoice Company",
        taxId: "CZ12345678",
      },
    };
    const view = render(
      <CheckoutStatusPage
        locale="en-US"
        status={{
          ...baseStatus,
          orderId: workspaceReservationIdSchema.make("operational-order-id"),
          supportContactPrefill: {
            name: "Sensitive Customer",
            email: testEmailAddress("sensitive"),
            phone: "+420777777777",
          },
          ...internalOrderFields,
          summary: {
            kind: "cowork",
            entryTier: "open-space",
            coffee: false,
            reservedFrom: Temporal.Instant.from("2026-06-19T22:00:00Z"),
            reservedUntil: Temporal.Instant.from("2026-06-20T22:00:00Z"),
            price: { value: 35_000, exponent: 2, currency: "CZK" },
          },
        }}
      />
    );

    const href = view
      .getByRole("link", { name: "Book again" })
      .getAttribute("href");
    const url = new URL(href ?? "", "https://deskohub.local");
    expect([...url.searchParams.keys()]).toEqual(["entryTier", "coffee"]);
    expect(href).not.toContain("operational-order-id");
    expect(href).not.toContain("Sensitive");
    expect(href).not.toContain(
      encodeURIComponent(testEmailAddress("sensitive"))
    );
    expect(href).not.toContain("provider-order-id");
    expect(href).not.toContain("payment-attempt-id");
    expect(href).not.toContain("SECRET-DISCOUNT");
    expect(href).not.toContain("123456");
    expect(href).not.toContain("Invoice");
    expect(href).not.toContain("CZ12345678");
    expect(href).not.toContain("35000");
    expect(href).not.toContain("2026-06");
    const completedOrderStep = view.container.querySelector(
      "main ol > li:nth-child(1) > a"
    );
    expect(completedOrderStep).not.toBeNull();
    expect(completedOrderStep?.getAttribute("href")).toBe(href);
  });

  test("keeps the generic office start for an unusable booking shape", () => {
    const view = render(
      <CheckoutStatusPage
        locale="en-US"
        status={{
          ...baseStatus,
          kind: "office",
          summary: {
            kind: "office",
            reservedFrom: Temporal.Instant.from("2026-06-12T08:00:00Z"),
            reservedUntil: Temporal.Instant.from("2026-06-14T08:00:00Z"),
            seats: 3,
            price: { value: 442_500, exponent: 2, currency: "CZK" },
          },
        }}
      />
    );
    expect(
      view
        .getByRole("link", { name: "Start a new reservation" })
        .getAttribute("href")
    ).toBe("/en-US/reservation/office");
  });

  test.each(["awaiting_delivery", "failed"] as const)(
    "keeps the PIN link and calendar and offers support while new access details are %s",
    (fulfillmentStatus) => {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          status={{
            ...reconstructedCoworkStatus,
            fulfillmentStatus,
            supportContactPrefill: {
              name: "Ada Lovelace",
              email: testEmailAddressForAda,
            },
          }}
        />
      );

      expect(
        view.container.querySelector("#checkout-status-access")
      ).not.toBeNull();
      expect(
        view.getByRole("button", {
          name: m.checkoutStatusAddToCalendar({}, { locale: "en-US" }),
        })
      ).toBeTruthy();
      const contactUrl = new URL(
        view.container
          .querySelector("#checkout-status-support-contact")
          ?.getAttribute("href") ?? "",
        "https://deskohub.local"
      );
      expect(contactUrl.searchParams.get("message")).toContain(
        reconstructedCoworkStatus.orderId
      );
    }
  );

  test("offers no support contact once the new access details are delivered", () => {
    const view = render(
      <CheckoutStatusPage locale="en-US" status={reconstructedCoworkStatus} />
    );

    expect(
      view.container.querySelector("#checkout-status-support-contact")
    ).toBeNull();
  });

  test("renders prefilled support contact link for failed fulfillment", () => {
    const view = render(
      <CheckoutStatusPage
        locale="en-US"
        status={{
          ...baseStatus,
          kind: "cowork",
          status: "fulfillment_failed",
          fulfillmentStatus: "failed",
          supportContactPrefill: {
            name: "Ada Lovelace",
            email: testEmailAddressForAda,
            phone: "+420777777777",
          },
          summary: {
            kind: "cowork",
            entryTier: "basic",
            coffee: false,
            reservedFrom: Temporal.Instant.from("2026-06-19T22:00:00.000Z"),
            reservedUntil: Temporal.Instant.from("2026-06-20T22:00:00.000Z"),
            price: { value: 35_000, exponent: 2, currency: "CZK" },
          },
        }}
      />
    );

    const link = view.getByRole("link", {
      name: "Send support request",
    });
    expect(link.id).toBe("checkout-status-support-contact");
    const href = link.getAttribute("href");
    expect(href?.startsWith("/en-US/contact?")).toBe(true);

    const contactUrl = new URL(href ?? "", "https://deskohub.local");
    expect(contactUrl.searchParams.get("name")).toBe("Ada Lovelace");
    expect(contactUrl.searchParams.get("email")).toBe(testEmailAddressForAda);
    expect(contactUrl.searchParams.get("phone")).toBe("+420777777777");
    expect(contactUrl.searchParams.get("message")).toBe(
      [
        "Hi Deskohub Workspace,",
        "",
        "My payment was received, but the reservation confirmation email did not arrive.",
        "",
        "Order reference: reservation-status-page",
        "Reservation: Basic Day Pass on Saturday, June 20, 2026",
        "",
        "Please help me get my secure access link.",
      ].join("\n")
    );
  });

  test.each([
    {
      locale: "en-US" as const,
      status: "fulfillment_failed" as const,
      expected: [
        "Hi Deskohub Workspace,",
        "",
        "My payment was received, but the reservation confirmation email did not arrive.",
        "",
        "Order reference: reservation-status-page",
        "",
        "Please help me get my secure access link.",
      ],
    },
    {
      locale: "en-US" as const,
      status: "late_payment_review" as const,
      expected: [
        "Hi Deskohub Workspace,",
        "",
        "My payment arrived after the reservation hold expired, and the payment status page says my reservation needs a manual check.",
        "",
        "Order reference: reservation-status-page",
        "",
        "Please confirm my reservation or refund the payment.",
      ],
    },
    {
      locale: "cs-CZ" as const,
      status: "payment_pending_delayed" as const,
      expected: [
        "Dobrý den,",
        "",
        "stránka se stavem platby u mé rezervace stále ukazuje, že se platba zpracovává.",
        "",
        "Číslo objednávky: reservation-status-page",
        "",
        "Prosím ověřte, jestli moje platba proběhla.",
      ],
    },
  ])(
    "leaves the reservation line out of the $status support request without reservation details ($locale)",
    ({ locale, status, expected }) => {
      const view = render(
        <CheckoutStatusPage
          locale={locale}
          status={{ ...baseStatus, status }}
        />
      );

      const href = view.container
        .querySelector("#checkout-status-support-contact")
        ?.getAttribute("href");
      const contactUrl = new URL(href ?? "", "https://deskohub.local");
      expect(contactUrl.searchParams.get("message")).toBe(expected.join("\n"));
    }
  );

  describe("a paid reservation awaiting its confirmation email", () => {
    const awaitingDeliveryStatus = (
      status: "paid_awaiting_delivery" | "paid_delivery_delayed",
      email: string | null = testEmailAddress("ada")
    ): CheckoutStatusViewModel => ({
      ...baseStatus,
      kind: "cowork",
      status,
      fulfillmentStatus: "awaiting_delivery",
      supportContactPrefill: {
        name: "Ada Lovelace",
        ...(email !== null && { email }),
      },
      summary: {
        kind: "cowork",
        entryTier: "basic",
        coffee: false,
        reservedFrom: Temporal.Instant.from("2026-06-19T22:00:00.000Z"),
        reservedUntil: Temporal.Instant.from("2026-06-20T22:00:00.000Z"),
        price: { value: 35_000, exponent: 2, currency: "CZK" },
      },
    });

    test("shows the recipient address and does not invite another booking while delivery is recent", () => {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          status={awaitingDeliveryStatus("paid_awaiting_delivery")}
        />
      );

      expect(
        view.getByRole("heading", {
          name: "Your reservation is paid and confirmed.",
        })
      ).toBeTruthy();
      expect(view.getByText(testEmailAddress("ada"))).toBeTruthy();
      expect(view.getByText(/You don't need to book again\./)).toBeTruthy();
      expect(
        view.container.querySelector("#checkout-status-reserve-again")
      ).toBeNull();
      expect(
        view.container.querySelector("#checkout-status-support-contact")
      ).toBeNull();
      expect(view.getByRole("link", { name: "Back home" })).toBeTruthy();
    });

    test("replaces rebooking with a support request once delivery is overdue", () => {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          status={awaitingDeliveryStatus("paid_delivery_delayed")}
        />
      );

      expect(
        view.getByRole("heading", {
          name: "Your reservation is confirmed, but the email hasn't arrived yet.",
        })
      ).toBeTruthy();
      expect(view.getByText(testEmailAddress("ada"))).toBeTruthy();
      expect(view.getByText(/may contain a typo/)).toBeTruthy();
      expect(view.queryByText(/update/i)).toBeNull();
      expect(
        view.container.querySelector("#checkout-status-reserve-again")
      ).toBeNull();

      const link = view.getByRole("link", { name: "Send support request" });
      expect(link.id).toBe("checkout-status-support-contact");
      const contactUrl = new URL(
        link.getAttribute("href") ?? "",
        "https://deskohub.local"
      );
      expect(contactUrl.searchParams.get("email")).toBe(
        testEmailAddress("ada")
      );
      expect(contactUrl.searchParams.get("message")).toContain(
        "the reservation confirmation email did not arrive."
      );
    });

    test("keeps the overdue guidance when the recipient address is unavailable", () => {
      const view = render(
        <CheckoutStatusPage
          locale="cs-CZ"
          status={awaitingDeliveryStatus("paid_delivery_delayed", null)}
        />
      );

      expectGuidanceWithoutAddress(
        view,
        m.checkoutStatusPaidDeliveryDelayedLeadWithoutEmail(
          {},
          { locale: "cs-CZ" }
        ),
        "Zaslat žádost o podporu"
      );
    });
  });

  describe("a paid reservation without a delivered confirmation", () => {
    const paidStatus = (
      overrides: Pick<CoworkStatus, "status"> &
        Partial<Pick<CoworkStatus, "paymentStatus" | "fulfillmentStatus">>,
      email: string | null = testEmailAddress("ada")
    ): CoworkStatus => ({
      ...baseStatus,
      fulfillmentStatus: "processing",
      supportContactPrefill: {
        name: "Ada Lovelace",
        ...(email !== null && { email }),
      },
      summary: {
        kind: "cowork",
        entryTier: "basic",
        coffee: false,
        reservedFrom: Temporal.Instant.from("2026-06-19T22:00:00.000Z"),
        reservedUntil: Temporal.Instant.from("2026-06-20T22:00:00.000Z"),
        price: { value: 35_000, exponent: 2, currency: "CZK" },
      },
      ...overrides,
    });
    const queryRestartActions = (container: HTMLElement) => ({
      reserveAgain: container.querySelector("#checkout-status-reserve-again"),
      orderStep: container.querySelector("main ol > li:nth-child(1) > a"),
    });

    test("points a bounced confirmation to support with its address instead of a rebook", () => {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          status={paidStatus({
            status: "fulfillment_failed",
            fulfillmentStatus: "failed",
          })}
        />
      );

      expect(view.getByText(testEmailAddress("ada"))).toBeTruthy();
      expect(
        view.getByText(
          /Your payment went through and your reservation is saved/
        )
      ).toBeTruthy();
      expect(view.getByText(/You don't need to book again\./)).toBeTruthy();
      expect(view.queryByText(/confirmed/)).toBeNull();
      expect(
        view.getByRole("link", { name: "Send support request" })
      ).toBeTruthy();
      expect(queryRestartActions(view.container)).toEqual({
        reserveAgain: null,
        orderStep: null,
      });
    });

    test("keeps bounced-confirmation guidance without a known address", () => {
      const view = render(
        <CheckoutStatusPage
          locale="cs-CZ"
          status={paidStatus(
            { status: "fulfillment_failed", fulfillmentStatus: "failed" },
            null
          )}
        />
      );

      expectGuidanceWithoutAddress(
        view,
        m.checkoutStatusFulfillmentFailedLeadWithoutEmail(
          {},
          { locale: "cs-CZ" }
        ),
        "Zaslat žádost o podporu"
      );
    });

    test("tells a customer whose payment is processing not to book again", () => {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          status={paidStatus({
            status: "pending",
            paymentStatus: "pending",
            fulfillmentStatus: "not_started",
          })}
        />
      );

      expect(
        view.getByRole("heading", {
          name: "Your payment is still being processed.",
        })
      ).toBeTruthy();
      expect(view.getByText(/You don't need to book again\./)).toBeTruthy();
      expect(view.queryByText(/confirmed/)).toBeNull();
      expect(
        view.container.querySelector("#checkout-status-support-contact")
      ).toBeNull();
      expect(queryRestartActions(view.container)).toEqual({
        reserveAgain: null,
        orderStep: null,
      });
    });

    test("points a payment unconfirmed past the cutoff to support, not a new checkout", () => {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          status={paidStatus({
            status: "payment_pending_delayed",
            paymentStatus: "pending",
            fulfillmentStatus: "not_started",
          })}
        />
      );

      // A local release cannot stop the provider payment from settling later.
      expect(
        view.getByText(
          /Don't book again until we confirm your payment or you hear from us/
        )
      ).toBeTruthy();
      expect(view.queryByText(/release/i)).toBeNull();
      const link = view.getByRole("link", { name: "Send support request" });
      const contactUrl = new URL(
        link.getAttribute("href") ?? "",
        "https://deskohub.local"
      );
      expect(contactUrl.searchParams.get("email")).toBe(
        testEmailAddress("ada")
      );
      expect(contactUrl.searchParams.get("message")).toContain(
        "Please check whether my payment went through."
      );
      expect(queryRestartActions(view.container)).toEqual({
        reserveAgain: null,
        orderStep: null,
      });
    });

    test("tells a paid customer awaiting confirmation not to book again", () => {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          status={paidStatus({ status: "paid_waiting_fulfillment" })}
        />
      );

      expect(
        view.getByRole("heading", {
          name: "Payment received. We're finishing your reservation.",
        })
      ).toBeTruthy();
      expect(view.getByText(/You don't need to book again\./)).toBeTruthy();
      expect(view.queryByText(/confirmed/)).toBeNull();
      expect(queryRestartActions(view.container)).toEqual({
        reserveAgain: null,
        orderStep: null,
      });
    });

    test("offers support once finishing a paid reservation takes too long", () => {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          status={paidStatus({ status: "paid_fulfillment_delayed" })}
        />
      );

      expect(view.getByText(/You don't need to book again\./)).toBeTruthy();
      expect(view.queryByText(/confirmed/)).toBeNull();
      const link = view.getByRole("link", { name: "Send support request" });
      expect(
        new URL(
          link.getAttribute("href") ?? "",
          "https://deskohub.local"
        ).searchParams.get("email")
      ).toBe(testEmailAddress("ada"));
      expect(queryRestartActions(view.container)).toEqual({
        reserveAgain: null,
        orderStep: null,
      });
    });
  });

  test("asks the customer to contact us about a late payment under review", () => {
    const view = render(
      <CheckoutStatusPage
        locale="en-US"
        status={{
          ...baseStatus,
          kind: "cowork",
          status: "late_payment_review",
          paymentStatus: "paid",
          fulfillmentStatus: "not_started",
          supportContactPrefill: {
            name: "Ada Lovelace",
            email: testEmailAddressForAda,
          },
          summary: {
            kind: "cowork",
            entryTier: "basic",
            coffee: false,
            reservedFrom: Temporal.Instant.from("2026-06-19T22:00:00.000Z"),
            reservedUntil: Temporal.Instant.from("2026-06-20T22:00:00.000Z"),
            price: { value: 35_000, exponent: 2, currency: "CZK" },
          },
        }}
      />
    );

    expect(view.queryByText(/We will email you/)).toBeNull();
    const link = view.getByRole("link", { name: "Send support request" });
    expect(link.id).toBe("checkout-status-support-contact");
    const contactUrl = new URL(
      link.getAttribute("href") ?? "",
      "https://deskohub.local"
    );
    expect(contactUrl.pathname).toBe("/en-US/contact");
    expect(contactUrl.searchParams.get("email")).toBe(testEmailAddressForAda);
    expect(contactUrl.searchParams.get("message")).toBe(
      [
        "Hi Deskohub Workspace,",
        "",
        "My payment arrived after the reservation hold expired, and the payment status page says my reservation needs a manual check.",
        "",
        "Order reference: reservation-status-page",
        "Reservation: Basic Day Pass on Saturday, June 20, 2026",
        "",
        "Please confirm my reservation or refund the payment.",
      ].join("\n")
    );
  });
});

describe("CheckoutStatusPage outcome sentences", () => {
  beforeAll(() => {
    registerWorkspaceComponentTestEnv();
  });

  afterAll(async () => {
    await unregisterWorkspaceComponentTestEnv();
  });

  const outcomes = [
    {
      status: "fulfilled",
      paymentStatus: "paid",
      fulfillmentStatus: "fulfilled",
      lead: m.checkoutStatusFulfilledLead,
      promisesDetailsEmail: true,
    },
    {
      status: "paid_awaiting_delivery",
      paymentStatus: "paid",
      fulfillmentStatus: "awaiting_delivery",
      lead: m.checkoutStatusPaidAwaitingDeliveryLeadWithoutEmail,
      promisesDetailsEmail: true,
    },
    {
      status: "pending",
      paymentStatus: "pending",
      fulfillmentStatus: "not_started",
      lead: m.checkoutStatusPendingLead,
      promisesDetailsEmail: true,
    },
    {
      status: "payment_failed",
      paymentStatus: "failed",
      fulfillmentStatus: "not_started",
      lead: m.checkoutStatusPaymentFailedLead,
      promisesDetailsEmail: false,
    },
    {
      status: "cancelled",
      paymentStatus: "cancelled",
      fulfillmentStatus: "not_started",
      lead: m.checkoutStatusCancelledLead,
      promisesDetailsEmail: false,
    },
    {
      status: "expired",
      paymentStatus: "expired",
      fulfillmentStatus: "not_started",
      lead: m.checkoutStatusExpiredLead,
      promisesDetailsEmail: false,
    },
  ] as const;

  test.each(
    outcomes.flatMap((outcome) =>
      (["en-US", "cs-CZ"] as const satisfies readonly Locale[]).map(
        (locale) => ({ ...outcome, locale })
      )
    )
  )(
    "server-renders the $status sentence as plain text in $locale",
    ({
      fulfillmentStatus,
      lead,
      locale,
      paymentStatus,
      promisesDetailsEmail,
      status,
    }) => {
      const container = document.createElement("div");
      container.innerHTML = renderToStaticMarkup(
        <CheckoutStatusPage
          locale={locale}
          status={{ ...baseStatus, status, paymentStatus, fulfillmentStatus }}
        />
      );

      const sentence = lead({}, { locale });
      expect(
        [...container.querySelectorAll("p")].some(
          (paragraph) => paragraph.textContent === sentence
        )
      ).toBe(true);
      expect(
        container.textContent?.includes(
          m.checkoutStatusMissingSummary({}, { locale })
        )
      ).toBe(promisesDetailsEmail);
    }
  );
});

describe("CheckoutStatusPage payment retry", () => {
  beforeAll(() => {
    registerWorkspaceComponentTestEnv();
  });

  afterEach(() => {
    cleanup();
  });

  afterAll(async () => {
    await unregisterWorkspaceComponentTestEnv();
  });

  const retries = [
    {
      kind: "cowork",
      retrySelection: {
        kind: "cowork",
        entryTier: "reserved-desk",
        date: "2099-06-12",
        coffee: true,
        monitorOption: undefined,
      },
      href: "/en-US/reservation/cowork?entryTier=reserved-desk&date=2099-06-12&coffee=true&monitorOption=none",
    },
    {
      kind: "meeting-room",
      retrySelection: {
        kind: "meeting-room",
        startDateTime: "2099-08-13T14:00",
        duration: "hour:4",
      },
      href: "/en-US/reservation/meeting-room?startDateTime=2099-08-13T14%3A00&duration=hour%3A4",
    },
    {
      kind: "office",
      retrySelection: {
        kind: "office",
        startsOn: "2099-06-20",
        dayCount: 5,
        seats: 4,
      },
      href: "/en-US/reservation/office?startsOn=2099-06-20&dayCount=5&seats=4",
    },
  ] as const;
  const retryStatuses = [
    { status: "payment_failed", paymentStatus: "failed" },
    { status: "cancelled", paymentStatus: "cancelled" },
    { status: "expired", paymentStatus: "expired" },
  ] as const;

  test.each(
    retries.flatMap((retry) =>
      retryStatuses.map((status) => ({ ...retry, ...status }))
    )
  )(
    "offers paying the same order again after a $status payment, with the $kind selection as its fallback",
    ({ href, kind, paymentStatus, retrySelection, status }) => {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          status={{
            ...baseStatus,
            kind,
            status,
            paymentStatus,
            fulfillmentStatus: "not_started",
            retrySelection,
          }}
        />
      );

      expect(
        view.container.querySelector("#checkout-status-try-payment-again")
      ).not.toBeNull();
      expect(
        view.container.querySelector("#checkout-status-reserve-again")
      ).toBeNull();
      expect(
        view.container
          .querySelector("main ol > li:nth-child(1) > a")
          ?.getAttribute("href")
      ).toBe(href);
    }
  );

  test.each(retryStatuses.slice(1))(
    "offers only booking again after a $status payment released at an unfinished bank step",
    ({ paymentStatus, status }) => {
      const [{ href, kind, retrySelection }] = retries;
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          status={{
            ...baseStatus,
            kind,
            status,
            paymentStatus,
            fulfillmentStatus: "not_started",
            paymentRetryUnavailable: true,
            paymentUnfinishedAtBankStep: true,
            retrySelection,
          }}
        />
      );

      expect(
        view.container.querySelector("#checkout-status-try-payment-again")
      ).toBeNull();
      const bookAgain = view.container.querySelector(
        "#checkout-status-reserve-again"
      );
      expect(bookAgain?.getAttribute("href")).toBe(href);
      expect(bookAgain?.textContent).toBe(
        m.checkoutStatusBookAgain({}, { locale: "en-US" })
      );
      expect(
        view.getByText(
          m.checkoutStatusUnfinishedBankStepLead({}, { locale: "en-US" })
        )
      ).toBeTruthy();
    }
  );

  test.each(retryStatuses)(
    "offers only booking again after a $status payment that a bank transfer could still pay",
    ({ paymentStatus, status }) => {
      const [{ href, kind, retrySelection }] = retries;
      const shown = (paymentRetryUnavailable?: true) =>
        render(
          <CheckoutStatusPage
            locale="en-US"
            status={{
              ...baseStatus,
              kind,
              status,
              paymentStatus,
              fulfillmentStatus: "not_started",
              ...(paymentRetryUnavailable && { paymentRetryUnavailable }),
              retrySelection,
            }}
          />
        );
      const retryable = shown();
      expect(
        retryable.container.querySelector("#checkout-status-try-payment-again")
      ).not.toBeNull();
      retryable.unmount();

      const { container, getByText } = shown(true);
      expect(
        container.querySelector("#checkout-status-try-payment-again")
      ).toBeNull();
      expect(
        container
          .querySelector("#checkout-status-reserve-again")
          ?.getAttribute("href")
      ).toBe(href);
      expect(
        getByText(
          m.checkoutStatusPaymentRetryUnavailableLead({}, { locale: "en-US" })
        )
      ).toBeTruthy();
    }
  );

  test("ignores a retry selection on a status that offers no retry", () => {
    const view = render(
      <CheckoutStatusPage
        locale="en-US"
        status={{
          ...baseStatus,
          status: "late_payment_refund",
          paymentStatus: "expired",
          fulfillmentStatus: "not_started",
          retrySelection: retries[0].retrySelection,
        }}
      />
    );

    const cta = view.container.querySelector("#checkout-status-reserve-again");
    expect(cta?.textContent).toBe(
      m.checkoutStatusReserveAgain({}, { locale: "en-US" })
    );
    expect(cta?.getAttribute("href")).toBe("/en-US/reservation/cowork");
  });
});

describe("CheckoutStatusPage payment page reopening", () => {
  beforeAll(() => {
    registerWorkspaceComponentTestEnv();
  });

  afterEach(() => {
    cleanup();
  });

  afterAll(async () => {
    await unregisterWorkspaceComponentTestEnv();
  });

  const openPaymentPageSelector = "#checkout-status-open-payment-page";
  const backHome = m.checkoutStatusBackHome({}, { locale: "en-US" });

  test.each(["page", "modal"] as const)(
    "leads the actions with the payment page while the payment is pending in %s presentation",
    (presentation) => {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          presentation={presentation}
          status={{
            ...baseStatus,
            status: "pending",
            paymentStatus: "pending",
            fulfillmentStatus: "not_started",
            paymentPageReopenable: true,
          }}
        />
      );

      const openPaymentPage = view.container.querySelector(
        openPaymentPageSelector
      );
      expect(openPaymentPage?.tagName).toBe("BUTTON");
      expect(openPaymentPage?.parentElement?.firstElementChild).toBe(
        openPaymentPage
      );
      expect(view.queryByRole("link", { name: backHome }) !== null).toBe(
        presentation === "page"
      );
    }
  );

  const statusesWithoutPaymentPage: readonly CheckoutStatusViewModel[] = [
    {
      orderId: workspaceReservationIdSchema.make("reservation-no-payment-page"),
      returnOutcome: "unknown",
      status: "not_found",
    },
    // Pending past the page's reopening window.
    {
      ...baseStatus,
      status: "pending",
      paymentStatus: "pending",
      fulfillmentStatus: "not_started",
    },
    ...checkoutStatusKinds
      .filter(
        (kind): kind is Exclude<CheckoutStatusKind, "not_found" | "pending"> =>
          kind !== "not_found" && kind !== "pending"
      )
      .map(
        (kind): CheckoutStatusViewModel => ({
          ...baseStatus,
          status: kind,
          paymentStatus: "pending",
          fulfillmentStatus: "not_started",
          paymentPageReopenable: true,
        })
      ),
  ];

  test.each(
    statusesWithoutPaymentPage.flatMap((status) =>
      (["page", "modal"] as const).map((presentation) => ({
        kind:
          status.status === "pending"
            ? "pending past its window"
            : status.status,
        presentation,
        status,
      }))
    )
  )(
    "offers no payment page for $kind in $presentation presentation",
    ({ presentation, status }) => {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          presentation={presentation}
          status={status}
        />
      );

      expect(view.container.querySelector(openPaymentPageSelector)).toBeNull();
    }
  );
});

describe("CheckoutStatusPage after a confirmed card decline", () => {
  beforeAll(registerWorkspaceComponentTestEnv);
  afterAll(unregisterWorkspaceComponentTestEnv);
  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    jest.useRealTimers();
  });

  const expiresAt = "2026-11-20T14:30:00Z";
  const pending = {
    ...reconstructedCoworkStatus,
    status: "pending",
    paymentStatus: "pending",
    fulfillmentStatus: "not_started",
    cardDeclined: true,
  } as const;

  const deadline = (locale: Locale) =>
    formatInstantDateTime({
      instant: Temporal.Instant.from(expiresAt),
      locale,
      timeZone: workspaceSiteConstants.location.timeZone,
    });

  const paymentMethods = (locale: Locale, withQr: boolean) => ({
    cardAvailable: false,
    continuePaymentAction: mock(async () => ({})),
    expiresAt,
    ...(withQr && {
      qrPayment: {
        accountNumber: "19-2000145399/0800",
        amount: "CZK 550.00",
        deadline: deadline(locale),
        expiresAt,
        qrCodeSource: "data:image/png;base64,iVBORw0KGgo=",
        variableSymbol: "0012345678",
      },
    }),
  });

  const expectPendingWithoutPayment = (view: ReturnType<typeof render>) => {
    const locale = "en-US";
    expect(
      view.getByRole("heading", {
        name: m.checkoutStatusCardDeclinedTitle({}, { locale }),
      })
    ).toBeTruthy();
    expect(
      view.getByText(m.checkoutStatusCardDeclinedLead({}, { locale }))
    ).toBeTruthy();
    expect(view.getByText("Profi Workstation")).toBeTruthy();
    expect(view.container.textContent).not.toContain(deadline(locale));
    expect(view.container.textContent).not.toMatch(
      /QR|bank transfer|0012345678|not charged/i
    );
    expect(view.queryByRole("img")).toBeNull();
    expect(view.queryByRole("button", { name: /payment|card/i })).toBeNull();
  };

  test("keeps the payment step current instead of announcing it as completed", () => {
    const locale = "en-US";
    const view = render(
      <CheckoutStatusPage locale={locale} status={pending} />
    );
    const payment = view
      .getByText(m.checkoutOrderStepPayment({}, { locale }))
      .closest("li");
    expect(payment?.getAttribute("aria-current")).toBe("step");
    expect(payment?.textContent).not.toContain(
      m.checkoutOrderStepCompleted({}, { locale })
    );
  });

  test.each([
    ["page", false],
    ["page", true],
    ["modal", false],
    ["modal", true],
  ] as const)(
    "offers only QR until the original deadline in the %s (QR issued %s)",
    (presentation, withQr) => {
      jest.useFakeTimers({ now: new Date("2026-11-20T14:29:59Z") });
      const locale = "en-US";
      const view = render(
        <CheckoutStatusPage
          locale={locale}
          presentation={presentation}
          status={pending}
          paymentMethods={paymentMethods(locale, withQr)}
        />
      );
      expect(
        view.getByRole("heading", {
          name: m.checkoutStatusCardDeclinedTitle({}, { locale }),
        })
      ).toBeTruthy();
      expect(view.getByText("Profi Workstation")).toBeTruthy();
      expect(view.getByText(pending.orderId)).toBeTruthy();
      expect(view.container.textContent).toContain(deadline(locale));
      expect(
        view.getByRole("button", {
          name: withQr ? "Payment sent" : "Show QR payment",
        })
      ).toBeTruthy();
      if (withQr) {
        expect(
          view.getByRole("img", { name: "Bank transfer QR code" })
        ).toBeTruthy();
        expect(
          view.queryByRole("button", { name: "Show QR payment" })
        ).toBeNull();
      } else {
        expect(view.queryByRole("img")).toBeNull();
      }
      expect(view.queryByRole("button", { name: /card/i })).toBeNull();
      expect(
        view.container.querySelector(
          "#checkout-status-try-payment-again, #checkout-status-reserve-again, #checkout-status-open-payment-page, main ol > li:nth-child(1) > a"
        )
      ).toBeNull();
      act(() => jest.advanceTimersByTime(1000));
      expectPendingWithoutPayment(view);
    }
  );

  test.each(["page", "modal"] as const)(
    "keeps a decline that arrives after Payment sent visible while waiting in the %s",
    (presentation) => {
      jest.useFakeTimers({ now: new Date("2026-11-20T14:29:00Z") });
      const locale = "en-US";
      const methods = paymentMethods(locale, true);
      const statusPage = (cardDeclined: true | undefined) => (
        <CheckoutStatusPage
          locale={locale}
          presentation={presentation}
          status={{ ...pending, cardDeclined }}
          paymentMethods={methods}
        />
      );
      // Only a decline opens the payment window in an account modal.
      const view = render(
        statusPage(presentation === "page" ? undefined : true)
      );
      fireEvent.click(view.getByRole("button", { name: "Payment sent" }));
      act(() => jest.advanceTimersByTime(1000));
      view.rerender(statusPage(true));
      const notice = m.checkoutStatusCardDeclinedTitle({}, { locale });
      const lead = m.checkoutStatusCardDeclinedQrIssuedLead(
        { deadline: deadline(locale) },
        { locale }
      );
      expect(view.getByText(`${notice} ${lead}`)).toBeTruthy();
      expect(
        view.getByRole("heading", {
          name: m.checkoutQrWaitTitle({}, { locale }),
        })
      ).toBeTruthy();
      expect(view.getByRole("timer").textContent).toBe("0:59");
      expect(view.getByText("Profi Workstation")).toBeTruthy();
      expect(view.queryByRole("button", { name: /payment|card/i })).toBeNull();
      expect(methods.continuePaymentAction).not.toHaveBeenCalled();
      act(() => jest.advanceTimersByTime(59_000));
      expect(view.queryByRole("timer")).toBeNull();
      expectPendingWithoutPayment(view);
    }
  );

  test.each(["page", "modal"] as const)(
    "keeps the same payment support link through local expiry and the next pending response in the %s",
    (presentation) => {
      jest.useFakeTimers({ now: new Date("2026-11-20T14:20:00Z") });
      const locale = "en-US";
      const screen = (
        <CheckoutStatusPage
          locale={locale}
          presentation={presentation}
          paymentMethods={paymentMethods(locale, true)}
          status={pending}
        />
      );
      const before = render(screen);
      fireEvent.click(before.getByRole("button", { name: "Payment sent" }));
      before.unmount();
      jest.setSystemTime(new Date("2026-11-20T14:29:59Z"));
      const waiting = render(screen);
      const contact = () =>
        waiting
          .getByRole("link", {
            name: /Contact support|Send support request/i,
          })
          .getAttribute("href");
      const href = contact();
      expect(href).toMatch(/^\/en-US\/contact/);
      act(() => jest.advanceTimersByTime(1000));
      expectPendingWithoutPayment(waiting);
      expect(contact()).toBe(href);
      waiting.rerender(
        <CheckoutStatusPage
          locale={locale}
          presentation={presentation}
          status={pending}
        />
      );
      expectPendingWithoutPayment(waiting);
      expect(contact()).toBe(href);
      waiting.rerender(
        <CheckoutStatusPage
          locale={locale}
          presentation={presentation}
          status={reconstructedCoworkStatus}
        />
      );
      expect(
        waiting.queryByRole("link", {
          name: /Contact support|Send support request/i,
        })
      ).toBeNull();
    }
  );

  test("never embeds expired transfer details in the initial document", () => {
    jest.useFakeTimers({ now: new Date(expiresAt) });
    const locale = "en-US";
    const html = renderToStaticMarkup(
      <CheckoutStatusPage
        locale={locale}
        paymentMethods={paymentMethods(locale, true)}
        status={pending}
      />
    );
    expect(html).toContain(m.checkoutStatusCardDeclinedTitle({}, { locale }));
    expect(html).not.toContain(deadline(locale));
    expect(html).not.toMatch(/Show QR payment|Payment sent|0012345678/);
    expect(html).toContain("Profi Workstation");
  });

  test.each(["page", "modal"] as const)(
    "keeps the summary and shows no QR instructions without an author window in the %s",
    (presentation) => {
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          presentation={presentation}
          status={{ ...pending, status: "payment_pending_delayed" }}
        />
      );
      expectPendingWithoutPayment(view);
      expect(
        view.getByRole("link", { name: "Send support request" })
      ).toBeTruthy();
    }
  );

  test.each(["page", "modal"] as const)(
    "a closed card page or a cancelled return alone is not a decline in the %s",
    (presentation) => {
      jest.useFakeTimers({ now: new Date("2026-11-20T14:00:00Z") });
      const ordinary = {
        ...reconstructedCoworkStatus,
        returnOutcome: "cancelled",
        status: "pending",
        paymentStatus: "pending",
        fulfillmentStatus: "not_started",
      } as const;
      const view = render(
        <CheckoutStatusPage
          locale="en-US"
          status={ordinary}
          presentation={presentation}
          paymentMethods={paymentMethods("en-US", false)}
        />
      );
      expect(view.queryByText(/declined/i)).toBeNull();
      expect(
        Boolean(view.queryByRole("button", { name: "Show QR payment" }))
      ).toBe(presentation === "page");
    }
  );

  test.each(supportedLocales)(
    "uses the localized deadline and instructions for each QR state in %s",
    (locale) => {
      jest.useFakeTimers({ now: new Date("2026-11-20T14:00:00Z") });
      for (const withQr of [false, true]) {
        const view = render(
          <CheckoutStatusPage
            locale={locale}
            status={pending}
            paymentMethods={paymentMethods(locale, withQr)}
          />
        );
        const lead = withQr
          ? m.checkoutStatusCardDeclinedQrIssuedLead
          : m.checkoutStatusCardDeclinedQrAvailableLead;
        const text = lead({ deadline: deadline(locale) }, { locale });
        expect(text).toContain(deadline(locale));
        expect(view.getByText(text)).toBeTruthy();
        view.unmount();
      }
    }
  );

  test("keeps the decline visible when the booking summary is unavailable", () => {
    const view = render(
      <CheckoutStatusPage
        locale="en-US"
        status={{ ...pending, summary: undefined }}
      />
    );
    expect(
      view.getByRole("heading", {
        name: m.checkoutStatusCardDeclinedTitle({}, { locale: "en-US" }),
      })
    ).toBeTruthy();
    expect(view.queryByText(/confirmation email/i)).toBeNull();
  });
});
