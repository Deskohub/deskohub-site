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
import assert from "node:assert/strict";
import { testEmailAddress } from "@deskohub/test-email";
import { getOfficeAdvertisedPriceRequest } from "@deskohub/workspace-domain/features/reservation/office-advertised-price";
import {
  act,
  cleanup,
  fireEvent,
  type RenderResult,
  render,
} from "@testing-library/react";
import { Effect } from "effect";
import {
  buildCoworkCheckoutSummary,
  buildCoworkReservationQuote as buildCoworkPriceQuote,
  buildDiscountedCoworkCheckoutSummary,
} from "@/features/checkout/checkout-quote.test-utils";
import { getOfficeCheckoutSummary } from "@/features/checkout/checkout-summary-office";
import { buildOfficeReservationQuote } from "@/features/checkout/reservation-quote-office";
import { m } from "@/features/i18n";
import { UnstyledButton } from "@/shared/components/ui/unstyled-button";
import { currencyCZK } from "@/shared/money/currencies";
import { formatMoney } from "@/shared/money/money";
import {
  type WorkspaceActionExecute,
  workspaceRouterPush,
  workspaceUseAction,
} from "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { checkoutPaymentActionCallbacks } from "./checkout-payment.test-utils";
import { openTestPaymentWindow } from "./payment-window-fixture";
import type { StartCheckoutPaymentAction } from "./use-checkout-pay-submission";

type PaymentActionData = Awaited<
  ReturnType<StartCheckoutPaymentAction>
>["data"];

const getPaymentButton = (view: RenderResult, name: string | RegExp) => {
  const button = view.getByRole("button", { name });
  assert(button instanceof HTMLButtonElement, "Payment button missing");
  return button;
};

const buildCoworkReservationQuote = (
  ...args: Parameters<typeof buildCoworkPriceQuote>
) => ({
  ...buildCoworkPriceQuote(...args),
  summary: buildCoworkCheckoutSummary(...args),
});

mock.module("server-only", () => ({}));
const submitReservationActions = await import(
  "@/features/reservation/actions/submit-reservation"
);
mock.module("@/features/reservation/actions/submit-reservation", () => ({
  ...submitReservationActions,
  submitReservation: mock(),
}));

// The early-performance request the pay consent adds when the service starts
// inside the withdrawal period, read from the message so the tests follow its
// wording.
const earlyPerformanceRequest = (() => {
  const request = m
    .checkoutPayConsent({}, { locale: "en-US" })
    .match(/<earlyPerformance>([\s\S]*?)<\/earlyPerformance>/)?.[1]
    ?.trim();
  if (!request) {
    throw new Error("checkoutPayConsent has no early-performance request");
  }
  return request;
})();

const includesEarlyPerformanceRequest = (name: string) =>
  name.includes(earlyPerformanceRequest);

beforeEach(() => {
  workspaceUseAction.mockReturnValue({
    execute: mock<WorkspaceActionExecute>(),
    isExecuting: false,
    result: {},
  });
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("CheckoutPayPage pricing change", () => {
  beforeAll(() => {
    registerWorkspaceComponentTestEnv();
  });

  afterEach(() => {
    cleanup();
  });

  afterAll(async () => {
    await unregisterWorkspaceComponentTestEnv();
  });

  test("requires review before exposing payment controls", async () => {
    const { CheckoutPayPage } = await import("./checkout-pay-page");
    const quote = buildCoworkReservationQuote({
      entryTier: "basic",
      coffee: false,
    });
    const freshPayUrl = "/en-US/checkout/pay?payState=fresh";
    const view = render(
      <CheckoutPayPage
        changedKeys={{
          sectionKeys: ["order", "total"],
          itemKeys: ["product:cowork:basic", "total:final"],
        }}
        freshPayUrl={freshPayUrl}
        locale="en-US"
        summary={quote.summary}
        variant="pricingChanged"
      />
    );

    expect(
      view.getByText(m.checkoutPayPricingChangedTitle({}, { locale: "en-US" }))
    ).toBeDefined();
    const reviewLink = view.getByRole("link", {
      name: m.checkoutPayReviewUpdatedPriceButton({}, { locale: "en-US" }),
    });
    expect(reviewLink.getAttribute("href")).toBe(freshPayUrl);
    expect(
      view.queryByRole("button", {
        name: m.checkoutPayOrderAndPayAmountButton(
          { amount: formatMoney(quote.summary.total, "en-US") },
          { locale: "en-US" }
        ),
      })
    ).toBeNull();
    expect(view.queryByRole("checkbox")).toBeNull();
  });
});

describe("CheckoutPayPage payment navigation", () => {
  beforeAll(() => {
    registerWorkspaceComponentTestEnv();
  });

  beforeEach(() => {
    workspaceRouterPush.mockClear();
  });

  afterEach(() => {
    cleanup();
    sessionStorage.removeItem(
      "deskohub:checkout-status-owner:/en-US/reservation/status/reservation-id"
    );
  });

  afterAll(async () => {
    await unregisterWorkspaceComponentTestEnv();
  });

  test("opens the payment gateway in a new tab and sends the original tab to status", async () => {
    const events: string[] = [];
    const execute = mock<WorkspaceActionExecute>(() => {
      events.push("execute");
    });
    const paymentWindow = openTestPaymentWindow();
    const openPaymentWindow = spyOn(window, "open").mockImplementation(() => {
      events.push("open");
      return paymentWindow;
    });
    workspaceUseAction.mockReturnValue({
      execute,
      isExecuting: false,
      result: {},
    });

    const { CheckoutPayPage } = await import("./checkout-pay-page");
    const quote = buildCoworkReservationQuote({
      entryTier: "basic",
      coffee: false,
    });
    const view = render(
      <CheckoutPayPage
        discountCodeForm={
          <UnstyledButton type="button">Apply discount</UnstyledButton>
        }
        locale="en-US"
        payStateToken="signed-summary"
        summary={quote.summary}
        variant="pay"
      />
    );

    expect(view.getByRole("button", { name: "Apply discount" })).toBeDefined();
    expect(view.queryByRole("button", { name: "Pay by QR" })).toBeNull();
    expect(view.getAllByRole("checkbox")).toHaveLength(1);
    expect(
      view.getByRole("checkbox", { name: includesEarlyPerformanceRequest })
    ).toBeDefined();
    fireEvent.click(view.getByRole("checkbox"));
    fireEvent.click(
      view.getByRole("button", {
        name: m.checkoutPayOrderAndPayAmountButton(
          { amount: formatMoney(quote.summary.total, "en-US") },
          { locale: "en-US" }
        ),
      })
    );

    expect(events).toEqual(["execute"]);
    expect(execute).toHaveBeenCalledWith({
      locale: "en-US",
      payStateToken: "signed-summary",
      legalConsent: true,
      earlyPerformanceConsent: true,
    });

    const actionOptions =
      checkoutPaymentActionCallbacks<PaymentActionData>(execute);

    act(() => {
      actionOptions.onSuccess({
        data: {
          status: "redirect",
          message: "",
          redirectUrl: "https://payments.example.test/checkout",
          statusUrl: "/en-US/reservation/status/reservation-id",
        },
      });
    });

    expect(events).toEqual(["execute", "open"]);
    expect(openPaymentWindow).toHaveBeenCalledTimes(1);
    expect(openPaymentWindow).toHaveBeenCalledWith(
      "https://payments.example.test/checkout",
      "_blank"
    );
    expect(paymentWindow.opener).toBeNull();
    expect(workspaceRouterPush).toHaveBeenCalledWith(
      "/en-US/reservation/status/reservation-id"
    );
    expect(
      sessionStorage.getItem(
        "deskohub:checkout-status-owner:/en-US/reservation/status/reservation-id"
      )
    ).toBe("true");
  });

  test("starts QR with the same signed checkout and consents, then opens Workspace status", async () => {
    const { CheckoutPayPage } = await import("./checkout-pay-page");
    const execute = mock<WorkspaceActionExecute>();
    workspaceUseAction.mockReturnValue({
      execute,
      isExecuting: false,
      result: {},
    });
    const startPaymentAction = mock(async () => ({}));
    const openPaymentWindow = spyOn(window, "open");
    const view = render(
      <CheckoutPayPage
        locale="en-US"
        payStateToken="signed-summary"
        startPaymentAction={startPaymentAction}
        summary={buildCoworkCheckoutSummary({
          entryTier: "basic",
          coffee: false,
        })}
        variant="pay"
      />
    );

    const heading = view.getByRole("heading", { name: /Order and pay.*CZK/ });
    const card = getPaymentButton(view, "Pay by card");
    const qr = getPaymentButton(view, "Pay by QR");
    expect(view.queryByRole("radio")).toBeNull();
    expect(card.disabled).toBe(true);
    expect(qr.disabled).toBe(true);
    expect(qr.getAttribute("aria-describedby")).toBe(heading.id);
    expect(
      view
        .getAllByRole("button", { name: /^Pay by / })
        .map((button) => button.textContent)
    ).toEqual(["Pay by QR", "Pay by card"]);
    const disclaimer = view.getByText(/Card payment opens in a new tab/);
    expect(disclaimer.closest("section")).toBe(card.closest("section"));
    expect(card.compareDocumentPosition(disclaimer)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
    expect(execute).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole("checkbox"));
    fireEvent.click(qr);

    expect(execute).toHaveBeenCalledWith({
      locale: "en-US",
      payStateToken: "signed-summary",
      legalConsent: true,
      earlyPerformanceConsent: true,
      method: "qr",
    });

    const actionOptions =
      checkoutPaymentActionCallbacks<PaymentActionData>(execute);
    act(() =>
      actionOptions.onSuccess({
        data: {
          status: "qr_pending",
          statusUrl: "/en-US/reservation/status/reservation-id",
        },
      })
    );
    expect(workspaceRouterPush).toHaveBeenCalledWith(
      "/en-US/reservation/status/reservation-id"
    );
    expect(openPaymentWindow).not.toHaveBeenCalled();
  });

  test.each(["en-US", "cs-CZ"] as const)(
    "offers accessible saved-card choices in %s and defaults to a new card",
    async (locale) => {
      const { CheckoutPayPage } = await import("./checkout-pay-page");
      const execute = mock<WorkspaceActionExecute>();
      workspaceUseAction.mockReturnValue({
        execute,
        isExecuting: false,
        result: {},
      });
      const card = {
        contractId: "dhcard001",
        circuit: "VISA",
        suffix: "4242",
      } as const;
      const quote = buildCoworkReservationQuote({
        entryTier: "basic",
        coffee: false,
      });
      const view = render(
        <CheckoutPayPage
          locale={locale}
          payStateToken="signed-summary"
          savedCards={[card]}
          summary={quote.summary}
          variant="pay"
        />
      );

      const newCard = view.getByRole("radio", {
        name: m.checkoutPayNewCard({}, { locale }),
      });
      const savedCardLabel = m.accountSavedCardDisplayWithSuffix(
        { circuit: "Visa", suffix: card.suffix },
        { locale }
      );
      const savedCard = view.getByRole("radio", { name: savedCardLabel });
      expect(newCard).toHaveProperty("checked", true);
      expect(savedCard).toHaveProperty("checked", false);
      expect(savedCard.getAttribute("data-slot")).toBe("checkout-saved-card");
      expect(savedCard.getAttribute("value")).toBeNull();
      expect(view.container.innerHTML).not.toContain(card.contractId);

      fireEvent.click(savedCard);
      expect(savedCard).toHaveProperty("checked", true);
      expect(newCard).toHaveProperty("checked", false);
      fireEvent.click(view.getByRole("checkbox"));
      fireEvent.click(
        view.getByRole("button", {
          name: m.checkoutPayOrderAndPayAmountButton(
            { amount: formatMoney(quote.summary.total, locale) },
            { locale }
          ),
        })
      );
      expect(execute).toHaveBeenCalledWith({
        locale,
        payStateToken: "signed-summary",
        legalConsent: true,
        savedCardId: card.contractId,
        earlyPerformanceConsent: true,
      });
    }
  );

  test("drops a saved-card choice when the available card list changes", async () => {
    const { CheckoutPayPage } = await import("./checkout-pay-page");
    const execute = mock<WorkspaceActionExecute>();
    workspaceUseAction.mockReturnValue({
      execute,
      isExecuting: false,
      result: {},
    });
    const quote = buildCoworkReservationQuote({
      entryTier: "basic",
      coffee: false,
    });
    const view = render(
      <CheckoutPayPage
        locale="en-US"
        payStateToken="signed-summary"
        savedCards={[
          { contractId: "dhcard001", circuit: "VISA", suffix: "4242" },
        ]}
        summary={quote.summary}
        variant="pay"
      />
    );
    fireEvent.click(
      view.getByRole("radio", { name: /Visa card ending in 4242/ })
    );

    view.rerender(
      <CheckoutPayPage
        locale="en-US"
        payStateToken="signed-summary"
        savedCards={[
          { contractId: "dhcard002", circuit: "MC", suffix: "1111" },
        ]}
        summary={quote.summary}
        variant="pay"
      />
    );
    expect(
      view.getByRole("radio", {
        name: m.checkoutPayNewCard({}, { locale: "en-US" }),
      })
    ).toHaveProperty("checked", true);
    fireEvent.click(view.getByRole("checkbox"));
    fireEvent.click(
      view.getByRole("button", {
        name: m.checkoutPayOrderAndPayAmountButton(
          { amount: formatMoney(quote.summary.total, "en-US") },
          { locale: "en-US" }
        ),
      })
    );
    expect(execute).toHaveBeenCalledWith({
      locale: "en-US",
      payStateToken: "signed-summary",
      legalConsent: true,
      earlyPerformanceConsent: true,
    });
  });

  test("does not send a saved-card choice with QR payment", async () => {
    const { CheckoutPayPage } = await import("./checkout-pay-page");
    const execute = mock<WorkspaceActionExecute>();
    workspaceUseAction.mockReturnValue({
      execute,
      isExecuting: false,
      result: {},
    });
    const quote = buildCoworkReservationQuote({
      entryTier: "basic",
      coffee: false,
    });
    const view = render(
      <CheckoutPayPage
        locale="en-US"
        payStateToken="signed-summary"
        savedCards={[
          { contractId: "dhcard001", circuit: "VISA", suffix: "4242" },
        ]}
        startPaymentAction={mock(async () => ({}))}
        summary={quote.summary}
        variant="pay"
      />
    );
    fireEvent.click(
      view.getByRole("radio", { name: /Visa card ending in 4242/ })
    );
    fireEvent.click(view.getByRole("checkbox"));
    fireEvent.click(view.getByRole("button", { name: "Pay by QR" }));
    expect(execute).toHaveBeenCalledWith({
      locale: "en-US",
      payStateToken: "signed-summary",
      legalConsent: true,
      earlyPerformanceConsent: true,
      method: "qr",
    });
  });

  test("disables saved-card choices while payment is being submitted", async () => {
    const { CheckoutPayPage } = await import("./checkout-pay-page");
    workspaceUseAction.mockReturnValue({
      execute: mock<WorkspaceActionExecute>(),
      isExecuting: true,
      result: {},
    });
    const quote = buildCoworkReservationQuote({
      entryTier: "basic",
      coffee: false,
    });
    const view = render(
      <CheckoutPayPage
        locale="en-US"
        payStateToken="signed-summary"
        savedCards={[
          { contractId: "dhcard001", circuit: "VISA", suffix: "4242" },
        ]}
        summary={quote.summary}
        variant="pay"
      />
    );

    expect(
      view.getByRole("radio", { name: /Visa card ending in 4242/ })
    ).toHaveProperty("disabled", true);
  });

  test.each([false, true])(
    "shows the Entry pack Pay path with coffee selected: %s",
    async (coffee) => {
      const { CheckoutPayPage } = await import("./checkout-pay-page");
      const execute = mock<WorkspaceActionExecute>();
      workspaceUseAction.mockReturnValue({
        execute,
        isExecuting: false,
        result: {},
      });
      const original = buildCoworkCheckoutSummary({
        entryTier: "open-space",
        coffee,
      });
      const total = currencyCZK(coffee ? 5000 : 0);
      const summary = {
        ...original,
        total,
        sections: original.sections.map((section) =>
          section.key === "order"
            ? {
                ...section,
                total,
                items: section.items.map((item) => ({
                  ...item,
                  amount: "product" in item ? currencyCZK(0) : total,
                })),
              }
            : {
                ...section,
                total,
                items: section.items.map((item) => ({
                  ...item,
                  amount: total,
                })),
              }
        ),
      };
      const checkout = (earlyPerformanceRequestRequired: boolean) => (
        <CheckoutPayPage
          earlyPerformanceRequestRequired={earlyPerformanceRequestRequired}
          key={
            earlyPerformanceRequestRequired ? "early-performance" : "standard"
          }
          locale="en-US"
          payStateToken="signed-entry-pack"
          startPaymentAction={mock(async () => ({}))}
          summary={summary}
          usesEntryPack
          variant="pay"
        />
      );
      const view = render(checkout(true));

      expect(view.queryByRole("button", { name: "Pay by QR" })).toBeNull();
      expect(view.queryByRole("button", { name: "Pay by card" })).toBeNull();
      expect(view.getByText("Entry pack · 1 entry")).toBeDefined();
      expect(
        view.queryAllByText(/Card payment opens in a new tab/)
      ).toHaveLength(coffee ? 1 : 0);
      const button = () =>
        getPaymentButton(
          view,
          coffee ? /^Order and pay CZK\s50$/ : "Book with 1 entry"
        );
      expect(button().disabled).toBe(true);
      fireEvent.click(button());
      expect(execute).not.toHaveBeenCalled();
      fireEvent.click(view.getByRole("checkbox"));
      fireEvent.click(button());
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledWith({
        earlyPerformanceConsent: true,
        legalConsent: true,
        locale: "en-US",
        payStateToken: "signed-entry-pack",
      });

      view.rerender(checkout(false));
      expect(button().disabled).toBe(true);
      expect(execute).toHaveBeenCalledTimes(1);
    }
  );

  test("shows the German order and pay heading with the signed total", async () => {
    const { CheckoutPayPage } = await import("./checkout-pay-page");
    const view = render(
      <CheckoutPayPage
        locale="de-DE"
        payStateToken="signed-summary"
        startPaymentAction={mock(async () => ({}))}
        summary={buildDiscountedCoworkCheckoutSummary({ basisPoints: 5000 })}
        variant="pay"
      />
    );

    expect(
      view.getByRole("heading", {
        name: /^Bestellen und bezahlen\s175\sCZK$/,
      })
    ).toBeDefined();
  });

  test("starts card directly and blocks both methods while card checkout starts", async () => {
    const { CheckoutPayPage } = await import("./checkout-pay-page");
    const execute = mock<WorkspaceActionExecute>();
    workspaceUseAction.mockReturnValue({
      execute,
      isExecuting: false,
      result: {},
    });
    const checkout = () => (
      <CheckoutPayPage
        locale="en-US"
        payStateToken="signed-summary"
        startPaymentAction={mock(async () => ({}))}
        summary={buildCoworkCheckoutSummary({
          entryTier: "basic",
          coffee: false,
        })}
        variant="pay"
      />
    );
    const view = render(checkout());
    fireEvent.click(view.getByRole("checkbox"));
    fireEvent.click(view.getByRole("button", { name: "Pay by card" }));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith({
      locale: "en-US",
      payStateToken: "signed-summary",
      legalConsent: true,
      earlyPerformanceConsent: true,
      method: "card",
    });

    workspaceUseAction.mockReturnValue({
      execute,
      isExecuting: true,
      result: {},
    });
    view.rerender(checkout());
    const pending = getPaymentButton(
      view,
      m.checkoutPaymentRetryPending({}, { locale: "en-US" })
    );
    const qr = getPaymentButton(view, "Pay by QR");
    expect(pending.disabled).toBe(true);
    expect(pending.getAttribute("aria-busy")).toBe("true");
    expect(qr.disabled).toBe(true);
    expect(qr.getAttribute("aria-busy")).toBeNull();
  });

  test("announces a payment start failure as an alert", async () => {
    const execute = mock<WorkspaceActionExecute>();
    workspaceUseAction.mockReturnValue({
      execute,
      isExecuting: false,
      result: {},
    });
    const { CheckoutPayPage } = await import("./checkout-pay-page");
    const quote = buildCoworkReservationQuote({
      entryTier: "basic",
      coffee: false,
    });
    const view = render(
      <CheckoutPayPage
        locale="en-US"
        payStateToken="signed-summary"
        summary={quote.summary}
        variant="pay"
      />
    );
    expect(view.queryByRole("alert")).toBeNull();
    fireEvent.click(view.getByRole("checkbox"));
    fireEvent.click(
      view.getByRole("button", {
        name: m.checkoutPayOrderAndPayAmountButton(
          { amount: formatMoney(quote.summary.total, "en-US") },
          { locale: "en-US" }
        ),
      })
    );

    const actionOptions =
      checkoutPaymentActionCallbacks<PaymentActionData>(execute);

    act(() => {
      actionOptions.onTransportError();
    });

    expect(view.getByRole("alert").textContent).toBe(
      m.checkoutPaySubmitError({}, { locale: "en-US" })
    );
  });

  test("omits the early-performance request when the withdrawal period has elapsed", async () => {
    const { CheckoutPayPage } = await import("./checkout-pay-page");
    const quote = buildCoworkReservationQuote({
      entryTier: "basic",
      coffee: false,
    });
    const view = render(
      <CheckoutPayPage
        earlyPerformanceRequestRequired={false}
        locale="en-US"
        payStateToken="signed-summary"
        summary={quote.summary}
        variant="pay"
      />
    );

    expect(view.getAllByRole("checkbox")).toHaveLength(1);
    expect(
      view.queryByRole("checkbox", { name: includesEarlyPerformanceRequest })
    ).toBeNull();
    expect(
      view
        .getByRole("link", { name: "General Terms and Conditions" })
        .getAttribute("href")
    ).toBe("/en-US/terms-and-conditions");
    expect(
      view.getByRole("link", { name: "Operating Rules" }).getAttribute("href")
    ).toBe("/en-US/operating-rules");
  });

  test("does not open a payment tab for an internal zero-total checkout", async () => {
    const openPaymentWindow = spyOn(window, "open");
    const execute = mock<WorkspaceActionExecute>();
    workspaceUseAction.mockReturnValue({
      execute,
      isExecuting: false,
      result: {},
    });

    const { CheckoutPayPage } = await import("./checkout-pay-page");
    const view = render(
      <CheckoutPayPage
        locale="en-US"
        payStateToken="signed-summary"
        startPaymentAction={mock(async () => ({}))}
        summary={buildDiscountedCoworkCheckoutSummary({ basisPoints: 10_000 })}
        variant="pay"
      />
    );

    expect(view.queryByRole("group", { name: "Payment method" })).toBeNull();

    fireEvent.click(view.getByRole("checkbox"));
    fireEvent.click(
      view.getByRole("button", {
        name: m.checkoutPayOrderAndPayButton({}, { locale: "en-US" }),
      })
    );

    const actionOptions =
      checkoutPaymentActionCallbacks<PaymentActionData>(execute);

    act(() => {
      actionOptions.onSuccess({
        data: {
          status: "redirect",
          message: "",
          redirectUrl:
            "/en-US/reservation/status/reservation-id?outcome=success",
        },
      });
    });

    expect(openPaymentWindow).not.toHaveBeenCalled();
    expect(workspaceRouterPush).toHaveBeenCalledWith(
      "/en-US/reservation/status/reservation-id?outcome=success"
    );
    expect(
      view.queryByText(m.checkoutPayNoteBackToShop({}, { locale: "en-US" }))
    ).toBeNull();
  });
});

describe("CheckoutPayPage provider handoff", () => {
  beforeAll(() => {
    registerWorkspaceComponentTestEnv();
  });

  afterEach(() => {
    cleanup();
  });

  afterAll(async () => {
    await unregisterWorkspaceComponentTestEnv();
  });

  test.each(["en-US", "cs-CZ"] as const)(
    "explains the Nexi handoff and names the total on the pay button in %s",
    async (locale) => {
      const { CheckoutPayPage } = await import("./checkout-pay-page");
      const quote = buildCoworkReservationQuote({
        entryTier: "basic",
        coffee: false,
      });
      const view = render(
        <CheckoutPayPage
          locale={locale}
          payStateToken="signed-summary"
          summary={quote.summary}
          variant="pay"
        />
      );

      const backToShop = view.getByText(
        m.checkoutPayNoteBackToShop({}, { locale })
      );
      const amount = formatMoney(quote.summary.total, locale);
      expect(amount).toMatch(locale === "cs-CZ" ? /Kč/ : /CZK/);
      const payButton = view.getByRole("button", {
        name: m.checkoutPayOrderAndPayAmountButton({ amount }, { locale }),
      });
      expect(payButton).toHaveProperty("disabled", true);
      // The note follows the button it explains.
      expect(
        payButton.compareDocumentPosition(backToShop) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).not.toBe(0);
    }
  );

  test.each(["de-DE", "sk-SK"] as const)(
    "uses plain return instructions when the %s provider button label is unverified",
    async (locale) => {
      const { CheckoutPayProviderHandoff } = await import(
        "./checkout-pay-page-card"
      );
      const view = render(<CheckoutPayProviderHandoff locale={locale} />);
      expect(view.container.textContent).toContain(
        m.checkoutPayNoteBackToShop({}, { locale })
      );
      expect(view.container.querySelector('[class*="2D32AA"]')).toBeNull();
    }
  );

  test("reviews who is coming to an office and prices each person", async () => {
    const { CheckoutPayPage } = await import("./checkout-pay-page");
    const inviteeEmail = testEmailAddress("jana.novak");
    const startsOn = plainDateStringSchema.make("2026-11-18");
    const request = getOfficeAdvertisedPriceRequest({
      locale: "en-US",
      seats: 2,
      startsOn,
      endsOn: startsOn,
    });
    const quote = Effect.runSync(
      buildOfficeReservationQuote(request.reservation.details)
    );
    const [item] = quote.items;
    const view = render(
      <CheckoutPayPage
        locale="en-US"
        officeStartDateLabel="Wed, Nov 18"
        payStateToken="signed-summary"
        people={{
          contact: {
            name: "Alex Sample",
            email: testEmailAddress("alex.sample"),
          },
          contactAttends: true,
          invitees: [inviteeEmail],
          seatCapacity: 6,
        }}
        summary={getOfficeCheckoutSummary(quote)}
        variant="pay"
      />
    );

    const people = view.getByRole("list", {
      name: m.checkoutPeopleTitle({}, { locale: "en-US" }),
    });
    expect(people.querySelectorAll("li")).toHaveLength(2);
    expect(people.textContent).toContain("Alex Sample");
    expect(people.textContent).toContain(inviteeEmail);
    expect(view.container.textContent).toContain("Wed, Nov 18");
    expect(
      view.getByText(
        m.officePeopleCount({ count: 2, maximum: 6 }, { locale: "en-US" })
      )
    ).toBeDefined();
    expect(view.container.textContent).toContain(
      m.officePeoplePriceSeatLine(
        { count: 2, seatPrice: formatMoney(item.seatAmount, "en-US") },
        { locale: "en-US" }
      )
    );
  });

  test("renders the terms and early-performance consents unticked, for the customer to give", async () => {
    const { CheckoutPayPage } = await import("./checkout-pay-page");
    const quote = buildCoworkReservationQuote({
      entryTier: "basic",
      coffee: false,
    });
    const amount = formatMoney(quote.summary.total, "en-US");
    const payButtonName = m.checkoutPayOrderAndPayAmountButton(
      { amount },
      { locale: "en-US" }
    );
    const earlyPerformanceView = render(
      <CheckoutPayPage
        earlyPerformanceRequestRequired
        locale="en-US"
        payStateToken="signed-summary"
        summary={quote.summary}
        variant="pay"
      />
    );
    const earlyPerformanceCheckbox = earlyPerformanceView.getByRole(
      "checkbox",
      { name: /general terms and conditions/i }
    );

    expect(
      earlyPerformanceView.getByRole("checkbox", {
        name: includesEarlyPerformanceRequest,
      })
    ).toBe(earlyPerformanceCheckbox);
    expect(earlyPerformanceCheckbox.getAttribute("aria-checked")).toBe("false");
    expect(
      earlyPerformanceView.getByRole("button", { name: payButtonName })
    ).toHaveProperty("disabled", true);
    earlyPerformanceView.unmount();

    const legalOnlyView = render(
      <CheckoutPayPage
        earlyPerformanceRequestRequired={false}
        locale="en-US"
        payStateToken="signed-summary"
        summary={quote.summary}
        variant="pay"
      />
    );
    const legalConsentCheckbox = legalOnlyView.getByRole("checkbox", {
      name: /general terms and conditions/i,
    });

    expect(legalConsentCheckbox.getAttribute("aria-checked")).toBe("false");
    expect(
      legalOnlyView.queryByRole("checkbox", {
        name: includesEarlyPerformanceRequest,
      })
    ).toBeNull();
    expect(
      legalOnlyView.getByRole("button", { name: payButtonName })
    ).toHaveProperty("disabled", true);
  });

  test("updates the pay button total when a discount changes it", async () => {
    const { CheckoutPayPage } = await import("./checkout-pay-page");
    const fullPrice = buildCoworkCheckoutSummary({
      entryTier: "basic",
      coffee: false,
    });
    const discounted = buildDiscountedCoworkCheckoutSummary({
      basisPoints: 5000,
    });
    const payButtonName = (summary: typeof fullPrice) =>
      m.checkoutPayOrderAndPayAmountButton(
        { amount: formatMoney(summary.total, "en-US") },
        { locale: "en-US" }
      );
    expect(payButtonName(discounted)).not.toBe(payButtonName(fullPrice));

    const view = render(
      <CheckoutPayPage
        locale="en-US"
        payStateToken="signed-summary"
        summary={fullPrice}
        variant="pay"
      />
    );
    expect(
      view.getByRole("button", { name: payButtonName(fullPrice) })
    ).toBeDefined();

    view.rerender(
      <CheckoutPayPage
        locale="en-US"
        payStateToken="signed-summary"
        summary={discounted}
        variant="pay"
      />
    );
    expect(
      view.getByRole("button", { name: payButtonName(discounted) })
    ).toBeDefined();
    expect(
      view.queryByRole("button", { name: payButtonName(fullPrice) })
    ).toBeNull();
  });
});

describe("CheckoutPayPage total beside an amount-free pay button", () => {
  beforeAll(() => {
    registerWorkspaceComponentTestEnv();
  });

  afterEach(() => {
    cleanup();
  });

  afterAll(async () => {
    await unregisterWorkspaceComponentTestEnv();
  });

  const payButtonIn = (view: ReturnType<typeof render>) =>
    view.getByRole("button", {
      name: m.checkoutPayOrderAndPayButton({}, { locale: "de-DE" }),
    });

  const describedTotalOf = (button: HTMLElement) => {
    const describedBy = button.getAttribute("aria-describedby");
    return describedBy ? document.getElementById(describedBy) : null;
  };

  test("shows the total directly above the de-DE legal order button and describes the button with it", async () => {
    const { CheckoutPayPage } = await import("./checkout-pay-page");
    const quote = buildCoworkReservationQuote({
      entryTier: "basic",
      coffee: false,
    });
    const view = render(
      <CheckoutPayPage
        locale="de-DE"
        payStateToken="signed-summary"
        summary={quote.summary}
        variant="pay"
      />
    );

    const payButton = payButtonIn(view);
    const total = describedTotalOf(payButton);
    expect(total?.textContent).toContain(
      formatMoney(quote.summary.total, "de-DE")
    );
    expect(total?.nextElementSibling).toBe(payButton);
  });

  test("updates the total beside the de-DE legal order button when a discount changes it", async () => {
    const { CheckoutPayPage } = await import("./checkout-pay-page");
    const fullPrice = buildCoworkCheckoutSummary({
      entryTier: "basic",
      coffee: false,
    });
    const discounted = buildDiscountedCoworkCheckoutSummary({
      basisPoints: 5000,
    });
    const view = render(
      <CheckoutPayPage
        locale="de-DE"
        payStateToken="signed-summary"
        summary={fullPrice}
        variant="pay"
      />
    );

    view.rerender(
      <CheckoutPayPage
        locale="de-DE"
        payStateToken="signed-summary"
        summary={discounted}
        variant="pay"
      />
    );

    const total = describedTotalOf(payButtonIn(view));
    expect(total?.textContent).toContain(
      formatMoney(discounted.total, "de-DE")
    );
    expect(total?.textContent).not.toContain(
      formatMoney(fullPrice.total, "de-DE")
    );
  });

  test.each(["cs-CZ", "en-US", "uk-UA", "sk-SK"] as const)(
    "keeps the total on the pay button alone in %s",
    async (locale) => {
      const { CheckoutPayPage } = await import("./checkout-pay-page");
      const quote = buildCoworkReservationQuote({
        entryTier: "basic",
        coffee: false,
      });
      const view = render(
        <CheckoutPayPage
          locale={locale}
          payStateToken="signed-summary"
          summary={quote.summary}
          variant="pay"
        />
      );

      const payButton = view.getByRole("button", {
        name: m.checkoutPayOrderAndPayAmountButton(
          { amount: formatMoney(quote.summary.total, locale) },
          { locale }
        ),
      });
      expect(payButton.hasAttribute("aria-describedby")).toBe(false);
      expect(payButton.parentElement?.textContent).toBe(payButton.textContent);
    }
  );

  test("keeps the total beside the de-DE legal order button while the payment starts", async () => {
    const { CheckoutPaySubmitButton } = await import(
      "./checkout-pay-page-card"
    );
    const { total } = buildCoworkCheckoutSummary({
      entryTier: "basic",
      coffee: false,
    });
    const view = render(
      <CheckoutPaySubmitButton
        locale="de-DE"
        pending
        total={total}
        variant="pay"
      />
    );

    const describedTotal = describedTotalOf(view.getByRole("button"));
    expect(describedTotal?.textContent).toContain(formatMoney(total, "de-DE"));
  });

  test("shows no separate total beside a de-DE order button without a charge", async () => {
    const { CheckoutPaySubmitButton } = await import(
      "./checkout-pay-page-card"
    );
    const view = render(
      <CheckoutPaySubmitButton locale="de-DE" variant="pay" />
    );

    const payButton = payButtonIn(view);
    expect(payButton.hasAttribute("aria-describedby")).toBe(false);
    expect(payButton.parentElement?.textContent).toBe(payButton.textContent);
  });
});
