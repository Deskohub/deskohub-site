import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { testEmailAddress } from "@deskohub/test-email";
import { emptyBusinessBillingSelection } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { type OrderId, orderIdSchema } from "@/features/order";
import { currencyCZK } from "@/shared/money/currencies";
import { elementOf } from "@/shared/testing/dom-element.test-utils";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { unlimitedCheckoutPredecessorLimit } from "../unlimited-pass-checkout";

mock.module("next/image", () => ({ default: () => null }));

registerWorkspaceComponentTestEnv();
const { act, cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);
const { QueryProvider } = await import("@/shared/components/query-provider");
const { m } = await import("@/features/i18n");
const { UnlimitedPassCheckout } = await import("./unlimited-pass-checkout");

const replaceState = spyOn(window.history, "replaceState").mockImplementation(
  () => {}
);
afterEach(() => {
  cleanup();
  replaceState.mockClear();
});
afterAll(() => {
  replaceState.mockRestore();
  return unregisterWorkspaceComponentTestEnv();
});

const checkoutUrl = () => {
  const path = replaceState.mock.calls.at(-1)?.[2];
  if (!path) throw new Error("Checkout did not update its URL");
  return new URL(path, "https://deskohub.example");
};

const locale = "en-US";
const today = plainDateStringSchema.make("2026-10-25");
const openSpaceStart = plainDateStringSchema.make("2026-11-01");
const monitorStart = plainDateStringSchema.make("2026-11-02");
const lastStartDate = plainDateStringSchema.make("2026-11-24");
const buyerEmail = testEmailAddress("unlimited-pass-buyer");
const holderEmail = testEmailAddress("unlimited-pass-holder");
const recipientName = "Ája O’Connell-Svobodová";
const recipientNameLabel = m.unlimitedPassRecipientName({}, { locale });
const enterRecipientName = (view: {
  getByRole: (role: string, options: { name: string }) => Element;
}) =>
  fireEvent.change(view.getByRole("textbox", { name: recipientNameLabel }), {
    target: { value: recipientName },
  });
const earlyStart = m.unlimitedPassEarlyStartConsent({}, { locale });
const availability = {
  status: "ready",
  today,
  lastStartDate,
  starts: {
    "open-space": [openSpaceStart],
    "reserved-desk": [],
    "reserved-desk-workstation": {
      "2x27-qhd": [openSpaceStart],
      "2x32-qhd": [monitorStart],
      "2x27-4k": [],
      "2x32-4k": [],
    },
  },
} as const;

const base = {
  locale,
  buyer: { kind: "linked", name: "Fixture Buyer", email: buyerEmail },
  initialOptions: { tier: "open-space", coffee: false },
  initialStartDate: openSpaceStart,
  initialBounds: { today, lastStartDate },
  discountCodeEntryEnabled: false,
  getAvailability: async () => ({ data: availability }),
  beginCheckout: async () => ({}),
  repriceCheckout: async () => ({}),
  payCheckout: async () => ({}),
} as const;

const readyCheckout = {
  status: "ready",
  validFrom: openSpaceStart,
  lastUsableDate: "2026-11-30",
  disclosure: { documents: [] },
  price: {
    fingerprint: "a".repeat(64),
    subtotal: currencyCZK(349000),
    total: currencyCZK(349000),
    discounts: [],
  },
} as const;

const renewalAuthorization = {
  amount: currencyCZK(399000),
  nextRenewalOn: plainDateStringSchema.make("2026-12-01"),
  termsHash: "b".repeat(64),
};
const renewalDisclosure = {
  ...renewalAuthorization,
  termsPath: "/en-US/terms-and-conditions#section-16",
};

test("auto renewal carries the choice through Details and requires each applicable Pay consent", async () => {
  const requests: unknown[] = [];
  const payments: unknown[] = [];
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        autoRenewAvailable
        beginCheckout={async (input) => {
          requests.push(input);
          return {
            data: {
              ...readyCheckout,
              autoRenew: true,
              disclosure: {
                documents: [],
                earlyStartRequest: earlyStart,
                renewal: renewalDisclosure,
              },
            },
          };
        }}
        payCheckout={async (input) => {
          payments.push(input);
          return {};
        }}
      />
    </QueryProvider>
  );
  const oneTime = view.getByRole<HTMLInputElement>("radio", {
    name: m.unlimitedPassCheckoutOneTime({}, { locale }),
  });
  const autoRenew = view.getByRole<HTMLInputElement>("radio", {
    name: m.unlimitedPassCheckoutAutoRenew({}, { locale }),
  });
  expect(oneTime.checked).toBe(true);
  fireEvent.click(autoRenew);
  expect(checkoutUrl().searchParams.get("autoRenew")).toBe("true");
  fireEvent.click(oneTime);
  expect(checkoutUrl().searchParams.has("autoRenew")).toBe(false);
  fireEvent.click(autoRenew);
  const proceed = view.getByRole<HTMLButtonElement>("button", {
    name: /continue/i,
  });
  await waitFor(() => expect(proceed.disabled).toBe(false));
  fireEvent.click(proceed);
  expect(checkoutUrl().searchParams.get("step")).toBe("details");
  expect(checkoutUrl().searchParams.get("autoRenew")).toBe("true");
  expect(
    view.queryByRole("checkbox", {
      name: m.entryPackCheckoutGift({}, { locale }),
    })
  ).toBeNull();
  fireEvent.click(view.getByRole("button", { name: /continue/i }));
  const pay = await view.findByRole<HTMLButtonElement>("button", {
    name: /pay/i,
  });
  expect(requests[0]).toMatchObject({ autoRenew: true, buyerEmail });
  expect(requests[0]).not.toHaveProperty("holderEmail");
  expect(
    view.getByText(/per month over a 365-day year/i).textContent
  ).toContain("4,045.42");
  expect(view.getByText(/first renewal on Dec 1, 2026/i).textContent).toContain(
    "3,990"
  );
  expect(
    view.getByRole("link", { name: "auto-renewal terms" }).getAttribute("href")
  ).toBe(renewalDisclosure.termsPath);
  const passesLink = view.getByRole("link", {
    name: `Account → ${m.accountSectionPasses({}, { locale })}`,
  });
  expect(passesLink.getAttribute("href")).toBe("/en-US/account/passes");
  expect(passesLink.getAttribute("target")).toBe("_blank");
  expect(passesLink.getAttribute("rel")).toBe("noreferrer");
  const ordinary = view.getByRole("checkbox", { name: /general terms/i });
  const start = view.getByRole("checkbox", { name: earlyStart });
  expect(earlyStart).toContain("on or after the start date");
  expect(earlyStart).toContain("fully performed");
  const recurring = view.getByRole("checkbox", {
    name: m.unlimitedPassCheckoutAutoRenewConsent({}, { locale }),
  });
  expect(recurring.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(ordinary);
  fireEvent.click(recurring);
  expect(pay.disabled).toBe(true);
  fireEvent.click(start);
  expect(pay.disabled).toBe(false);

  fireEvent.click(
    view.getByRole("button", {
      name: `${m.unlimitedPassCheckoutHolder({}, { locale })} ${m.checkoutOrderStepCompleted({}, { locale })}`,
    })
  );
  expect(checkoutUrl().searchParams.get("autoRenew")).toBe("true");
  fireEvent.click(view.getByRole("button", { name: /continue/i }));
  const nextPay = await view.findByRole<HTMLButtonElement>("button", {
    name: /pay/i,
  });
  const freshRecurring = view.getByRole("checkbox", {
    name: m.unlimitedPassCheckoutAutoRenewConsent({}, { locale }),
  });
  expect(freshRecurring.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(view.getByRole("checkbox", { name: /general terms/i }));
  fireEvent.click(view.getByRole("checkbox", { name: earlyStart }));
  expect(nextPay.disabled).toBe(true);
  fireEvent.click(freshRecurring);
  fireEvent.click(nextPay);
  await waitFor(() =>
    expect(payments).toEqual([
      expect.objectContaining({
        accepted: true,
        unlimitedEarlyStartAccepted: true,
        displayedPriceFingerprint: readyCheckout.price.fingerprint,
        renewalAuthorization,
      }),
    ])
  );
  expect(freshRecurring.getAttribute("aria-checked")).toBe("true");
});

test("business Pay retains renewal consent on invalid codes and payment errors without asking for consumer early start", async () => {
  const payments: unknown[] = [];
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        discountCodeEntryEnabled
        initialPayment={{
          orderId: orderIdSchema.make(crypto.randomUUID()),
          selection: { ...base.initialOptions, startDate: openSpaceStart },
          state: {
            ...readyCheckout,
            autoRenew: true,
            disclosure: {
              documents: [],
              earlyStartRequest: earlyStart,
              renewal: renewalDisclosure,
            },
            billing: emptyBusinessBillingSelection,
          },
        }}
        repriceCheckout={async () => ({
          data: { status: "code_unavailable" },
        })}
        payCheckout={async (input) => {
          payments.push(input);
          return { serverError: "synthetic temporary error" };
        }}
      />
    </QueryProvider>
  );
  expect(view.queryByRole("checkbox", { name: earlyStart })).toBeNull();
  const ordinary = view.getByRole("checkbox", { name: /general terms/i });
  const recurring = view.getByRole("checkbox", {
    name: m.unlimitedPassCheckoutAutoRenewConsent({}, { locale }),
  });
  const pay = view.getByRole<HTMLButtonElement>("button", { name: /pay/i });
  fireEvent.click(ordinary);
  expect(pay.disabled).toBe(true);
  fireEvent.click(recurring);
  expect(pay.disabled).toBe(false);

  fireEvent.change(
    view.getByRole("textbox", {
      name: m.checkoutDiscountCodeLabel({}, { locale }),
    }),
    { target: { value: "UNAVAILABLE" } }
  );
  fireEvent.click(
    view.getByRole("button", {
      name: m.checkoutDiscountCodeApply({}, { locale }),
    })
  );
  await view.findByText(m.checkoutDiscountCodeUnavailable({}, { locale }));
  expect(ordinary.getAttribute("aria-checked")).toBe("true");
  expect(recurring.getAttribute("aria-checked")).toBe("true");
  expect(pay.disabled).toBe(false);

  fireEvent.click(pay);
  await view.findByText(m.actionFailedUnexpectedly({}, { locale }));
  expect(payments).toEqual([
    expect.objectContaining({
      accepted: true,
      billing: emptyBusinessBillingSelection,
      renewalAuthorization,
      unlimitedEarlyStartAccepted: false,
    }),
  ]);
  expect(ordinary.getAttribute("aria-checked")).toBe("true");
  expect(recurring.getAttribute("aria-checked")).toBe("true");
  expect(pay.disabled).toBe(false);
});

test("Pay refreshes the renewal disclosure and requires fresh consent after repricing and a payment retry", async () => {
  const discountPrice = { ...readyCheckout.price, fingerprint: "c".repeat(64) };
  const updatedRenewal = {
    ...renewalDisclosure,
    termsHash: "d".repeat(64),
    amount: currencyCZK(410000),
  };
  const paymentRequests: unknown[] = [];
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        discountCodeEntryEnabled
        initialPayment={{
          orderId: orderIdSchema.make(crypto.randomUUID()),
          selection: { ...base.initialOptions, startDate: openSpaceStart },
          state: {
            ...readyCheckout,
            autoRenew: true,
            disclosure: { documents: [], renewal: renewalDisclosure },
            billing: { purpose: "personal", invoice: "none" },
          },
        }}
        repriceCheckout={async () => ({
          data: { status: "ready", price: discountPrice },
        })}
        payCheckout={async (input) => {
          paymentRequests.push(input);
          return {
            data: {
              status: "terms_changed",
              disclosure: {
                documents: [],
                ...(paymentRequests.length === 1 && {
                  renewal: updatedRenewal,
                }),
              },
            },
          };
        }}
      />
    </QueryProvider>
  );
  const ordinary = view.getByRole("checkbox", { name: /general terms/i });
  const recurring = view.getByRole("checkbox", {
    name: m.unlimitedPassCheckoutAutoRenewConsent({}, { locale }),
  });
  const pay = view.getByRole<HTMLButtonElement>("button", { name: /pay/i });
  fireEvent.click(ordinary);
  fireEvent.click(recurring);
  expect(pay.disabled).toBe(false);
  const code = view.getByRole<HTMLInputElement>("textbox", {
    name: m.checkoutDiscountCodeLabel({}, { locale }),
  });
  fireEvent.change(code, { target: { value: "DISCOUNT" } });
  fireEvent.click(
    view.getByRole("button", {
      name: m.checkoutDiscountCodeApply({}, { locale }),
    })
  );
  await waitFor(() => expect(code.value).toBe(""));
  expect(recurring.getAttribute("aria-checked")).toBe("false");
  expect(pay.disabled).toBe(true);
  fireEvent.click(ordinary);
  fireEvent.click(recurring);
  fireEvent.click(pay);
  await view.findByText(m.entryPackCheckoutTermsChanged({}, { locale }));
  expect(view.getByText(/first renewal on Dec 1, 2026/i).textContent).toContain(
    "4,100"
  );
  expect(recurring.getAttribute("aria-checked")).toBe("false");
  expect(pay.disabled).toBe(true);
  fireEvent.click(ordinary);
  fireEvent.click(recurring);
  fireEvent.click(pay);
  await waitFor(() => expect(paymentRequests).toHaveLength(2));
  expect(paymentRequests[1]).toMatchObject({
    displayedPriceFingerprint: discountPrice.fingerprint,
    renewalAuthorization: {
      amount: updatedRenewal.amount,
      nextRenewalOn: updatedRenewal.nextRenewalOn,
      termsHash: updatedRenewal.termsHash,
    },
  });
  await view.findByRole("button", {
    name: m.entryPackCheckoutRefreshQuote({}, { locale }),
  });
  expect(view.queryByRole("button", { name: /pay/i })).toBeNull();
});

test("automatic renewal requires a payment for the first period", () => {
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        initialPayment={{
          orderId: orderIdSchema.make(crypto.randomUUID()),
          selection: { ...base.initialOptions, startDate: openSpaceStart },
          state: {
            ...readyCheckout,
            autoRenew: true,
            price: { ...readyCheckout.price, total: currencyCZK(0) },
            disclosure: { documents: [], renewal: renewalDisclosure },
            billing: { purpose: "personal", invoice: "none" },
          },
        }}
      />
    </QueryProvider>
  );
  fireEvent.click(view.getByRole("checkbox", { name: /general terms/i }));
  fireEvent.click(
    view.getByRole("checkbox", {
      name: m.unlimitedPassCheckoutAutoRenewConsent({}, { locale }),
    })
  );
  expect(
    view.getByRole<HTMLButtonElement>("button", {
      name: /order and pay/i,
    }).disabled
  ).toBe(true);
  expect(view.getByRole("alert").textContent).toContain(
    m.unlimitedPassCheckoutAutoRenewRequiresPayment({}, { locale })
  );
  expect(
    view.getByRole("button", {
      name: m.unlimitedPassCheckoutSwitchToOneTime({}, { locale }),
    })
  ).toBeDefined();
});

test("switching to one-time purchase on Pay downgrades a 100%-discounted auto-renew order and preserves billing and discount code", async () => {
  const originalOrderId = orderIdSchema.make(crypto.randomUUID());
  const billing = { purpose: "business" as const, invoice: "none" as const };
  const freePrice = {
    ...readyCheckout.price,
    total: currencyCZK(0),
    appliedDiscountCode: "FREE100",
    fingerprint: "fp-free-100",
  };
  const beginRequests: { orderId: OrderId }[] = [];
  const payRequests: unknown[] = [];
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        autoRenewAvailable
        initialAutoRenew
        initialPayment={{
          orderId: originalOrderId,
          selection: { ...base.initialOptions, startDate: openSpaceStart },
          state: {
            ...readyCheckout,
            autoRenew: true,
            price: freePrice,
            disclosure: { documents: [], renewal: renewalDisclosure },
            billing,
          },
        }}
        beginCheckout={async (input) => {
          beginRequests.push(input);
          return {
            data: {
              ...readyCheckout,
              status: "ready",
              disclosure: { documents: [] },
              price: freePrice,
            },
          };
        }}
        payCheckout={async (input) => {
          payRequests.push(input);
          return {
            data: {
              status: "paid",
              statusUrl: `/${locale}/status/${input.orderId}`,
            },
          };
        }}
      />
    </QueryProvider>
  );

  fireEvent.click(
    view.getByRole("button", {
      name: m.unlimitedPassCheckoutSwitchToOneTime({}, { locale }),
    })
  );

  await waitFor(() => expect(beginRequests).toHaveLength(1));
  expect(beginRequests[0]).toMatchObject({
    supersedeOrderId: originalOrderId,
    supersedeOrderIds: [originalOrderId],
    discountCodeOrderId: originalOrderId,
    buyerEmail,
  });
  expect(beginRequests[0]).not.toHaveProperty("autoRenew");

  const switchedOrderId = beginRequests[0]?.orderId;
  expect(switchedOrderId).toBeDefined();
  expect(switchedOrderId).not.toBe(originalOrderId);

  await waitFor(() =>
    expect(
      view.queryByRole("button", {
        name: m.unlimitedPassCheckoutSwitchToOneTime({}, { locale }),
      })
    ).toBeNull()
  );
  expect(
    view.queryByRole("checkbox", {
      name: m.unlimitedPassCheckoutAutoRenewConsent({}, { locale }),
    })
  ).toBeNull();
  expect(checkoutUrl().searchParams.has("autoRenew")).toBe(false);

  fireEvent.click(view.getByRole("checkbox", { name: /general terms/i }));
  const submitButton = view.getByRole<HTMLButtonElement>("button", {
    name: /order and pay/i,
  });
  expect(submitButton.disabled).toBe(false);
  fireEvent.click(submitButton);

  await waitFor(() => expect(payRequests).toHaveLength(1));
  expect(payRequests[0]).toMatchObject({
    orderId: switchedOrderId,
    billing,
    displayedPriceFingerprint: freePrice.fingerprint,
  });
  expect(payRequests[0]).not.toHaveProperty("renewalAuthorization");
});

type CheckoutProps = Parameters<typeof UnlimitedPassCheckout>[0];
type BeginRequest = Parameters<CheckoutProps["beginCheckout"]>[0];

/** A renewing order on Pay whose code brings its price to zero. */
const renewalPay = {
  orderId: orderIdSchema.make("5413f44e-80ef-430e-9663-ddd7242a2ee0"),
  selection: { ...base.initialOptions, startDate: openSpaceStart },
  state: {
    ...readyCheckout,
    autoRenew: true,
    price: {
      ...readyCheckout.price,
      total: currencyCZK(0),
      appliedDiscountCode: "FREE100",
      fingerprint: "c".repeat(64),
    },
    disclosure: { documents: [], renewal: renewalDisclosure },
    billing: { purpose: "personal", invoice: "none" },
  },
} as const;

const withUnappliedCode = (reason: "not-checked" | "unavailable") => ({
  ...readyCheckout,
  price: {
    ...readyCheckout.price,
    unappliedDiscountCode: { code: "FREE100", reason },
  },
});

const renderCheckout = (props: Partial<CheckoutProps>) =>
  render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        autoRenewAvailable
        discountCodeEntryEnabled
        {...props}
      />
    </QueryProvider>
  );

const switchToOneTime = (view: ReturnType<typeof render>) =>
  fireEvent.click(
    view.getByRole("button", {
      name: m.unlimitedPassCheckoutSwitchToOneTime({}, { locale }),
    })
  );

const findCodeField = (view: ReturnType<typeof render>) =>
  view.findByRole<HTMLInputElement>("textbox", {
    name: m.checkoutDiscountCodeLabel({}, { locale }),
  });

const continueDetails = (view: ReturnType<typeof render>) =>
  fireEvent.click(
    view.getByRole("button", { name: m.checkoutContinueButton({}, { locale }) })
  );

test.each([
  ["not-checked", m.checkoutDiscountCodeNotChecked],
  ["unavailable", m.checkoutDiscountCodeUnavailable],
] as const)(
  "Pay keeps a replaced order's %s discount code for another try",
  async (reason, message) => {
    const requests: unknown[] = [];
    const view = renderCheckout({
      initialAutoRenew: true,
      initialPayment: renewalPay,
      beginCheckout: async () => ({ data: withUnappliedCode(reason) }),
      repriceCheckout: async (input) => {
        requests.push(input);
        return {
          data: {
            status: "ready",
            price: { ...readyCheckout.price, appliedDiscountCode: "FREE100" },
          },
        };
      },
    });
    switchToOneTime(view);

    const code = await findCodeField(view);
    expect(view.getByRole("alert").textContent).toBe(message({}, { locale }));
    expect(code.value).toBe("FREE100");
    expect(requests).toEqual([]);

    fireEvent.click(
      view.getByRole("button", {
        name: m.checkoutDiscountCodeApply({}, { locale }),
      })
    );
    await view.findByText(
      m.entryPackCheckoutCodeApplied({ code: "FREE100" }, { locale })
    );
    expect(requests).toEqual([
      expect.objectContaining({
        submittedCode: "FREE100",
        displayedPriceFingerprint: readyCheckout.price.fingerprint,
      }),
    ]);
    expect(view.getByRole("alert").textContent).toBe("");
  }
);

test("a reloaded Pay shows the discount code its price doesn't include, except on a payment retry", async () => {
  const state = {
    ...withUnappliedCode("unavailable"),
    billing: renewalPay.state.billing,
  };
  const view = renderCheckout({ initialPayment: { ...renewalPay, state } });
  expect((await findCodeField(view)).value).toBe("FREE100");
  expect(view.getByRole("alert").textContent).toBe(
    m.checkoutDiscountCodeUnavailable({}, { locale })
  );
  cleanup();

  const retry = renderCheckout({
    initialPayment: {
      ...renewalPay,
      state: {
        ...state,
        priorPaymentAttemptId: paymentAttemptIdSchema.make("synthetic-attempt"),
      },
    },
  });
  expect(retry.getByRole("alert").textContent).toBe("");
});

test("a buyer who signs in while switching to one-time purchase keeps the order that holds the code", async () => {
  const assign = spyOn(window.location, "assign").mockImplementation(() => {});
  const begins: BeginRequest[] = [];
  try {
    const view = renderCheckout({
      initialAutoRenew: true,
      initialPayment: renewalPay,
      beginCheckout: async (input) => {
        begins.push(input);
        return { data: { status: "signed_out" } };
      },
    });
    switchToOneTime(view);
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    const returnTo = new URL(
      String(assign.mock.calls[0]?.[0]),
      "https://deskohub.example"
    ).searchParams.get("returnTo");
    assert(returnTo);
    const link = new URL(returnTo, "https://deskohub.example").searchParams;
    const [refused] = begins;
    assert(refused);
    expect(link.get("submittedOrder")).toBe(refused.orderId);
    expect(link.get("codeOrder")).toBe(renewalPay.orderId);
    cleanup();

    // The page hands the link's orders back after sign-in.
    const returned = renderCheckout({
      initialDetails: renewalPay.selection,
      initialDiscountCodeOrderId: renewalPay.orderId,
      draft: {
        kind: "submitted",
        orderId: refused.orderId,
        predecessorOrderIds: [],
      },
      beginCheckout: async (input) => {
        begins.push(input);
        return { data: withUnappliedCode("unavailable") };
      },
    });
    continueDetails(returned);
    expect((await findCodeField(returned)).value).toBe("FREE100");
    expect(begins[1]).toMatchObject({
      orderId: refused.orderId,
      discountCodeOrderId: renewalPay.orderId,
    });
    // Pay now shows the new order, which holds the code itself.
    expect(checkoutUrl().searchParams.has("codeOrder")).toBe(false);
  } finally {
    assign.mockRestore();
  }
});

test("turning automatic renewal off on Choose names the order whose code the next one takes over", async () => {
  const begins: BeginRequest[] = [];
  const view = renderCheckout({
    initialAutoRenew: true,
    initialPayment: renewalPay,
    draft: { kind: "resume", orderId: renewalPay.orderId, holderEmail: null },
    beginCheckout: async (input) => {
      begins.push(input);
      return begins.length === 1
        ? {
            data: {
              status: "capacity_unavailable",
              blockingDates: [],
              retiredPredecessorOrderIds: [renewalPay.orderId],
            },
          }
        : { data: withUnappliedCode("not-checked") };
    },
  });
  fireEvent.click(
    view.getByRole("button", {
      name: new RegExp(m.unlimitedPassCheckoutHolder({}, { locale }), "i"),
    })
  );
  fireEvent.click(
    view.getByRole("button", {
      name: new RegExp(m.unlimitedPassCheckoutChoose({}, { locale }), "i"),
    })
  );
  fireEvent.click(
    await view.findByRole("radio", {
      name: m.unlimitedPassCheckoutOneTime({}, { locale }),
    })
  );
  const continueChoose = async () => {
    const button = await waitFor(() => {
      const found = view
        .getAllByRole<HTMLButtonElement>("button", {
          name: m.checkoutContinueButton({}, { locale }),
        })
        .find(({ disabled }) => !disabled);
      assert(found);
      return found;
    });
    fireEvent.click(button);
  };
  await continueChoose();
  continueDetails(view);
  await waitFor(() => expect(begins).toHaveLength(1));
  expect(begins[0]).toMatchObject({ discountCodeOrderId: renewalPay.orderId });

  // The refusal retired the order, so only the link still names it.
  await waitFor(() =>
    expect(checkoutUrl().searchParams.get("codeOrder")).toBe(renewalPay.orderId)
  );
  expect(checkoutUrl().searchParams.has("predecessorOrder")).toBe(false);
});

test("Continue uses the selected tier's full-window starts and discards irrelevant add-ons", async () => {
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout {...base} />
    </QueryProvider>
  );
  const continueButton = view.getByRole<HTMLButtonElement>("button", {
    name: /continue/i,
  });
  await waitFor(() => expect(continueButton.disabled).toBe(false));
  expect(
    view.getByRole("switch", { name: /coffee for 30 days/i })
  ).toBeDefined();
  fireEvent.click(view.getByRole("switch"));
  const reservedDesk = m.passTierReservedDesk({}, { locale });
  const workstation = m.passTierWorkstation({}, { locale });
  fireEvent.click(
    view.getByRole("radio", {
      name: (name) =>
        name.startsWith(reservedDesk) && !name.startsWith(workstation),
    })
  );
  expect(view.queryByRole("switch")).toBeNull();
  expect(view.queryByText(/same monitor setup/i)).toBeNull();
  expect(
    view.getByText("There are no available start dates for this selection.")
  ).toBeDefined();
  expect(continueButton.disabled).toBe(true);

  fireEvent.click(
    view.getByRole("radio", { name: (name) => name.startsWith(workstation) })
  );
  expect(continueButton.disabled).toBe(true);
  fireEvent.click(view.getByRole("button", { name: /November 1st, 2026/i }));
  expect(continueButton.disabled).toBe(false);
  expect(view.getAllByText("Not free on all 30 days")).toHaveLength(3);
  fireEvent.click(view.getByRole("radio", { name: /32.*qhd/i }));
  expect(checkoutUrl().searchParams.has("startDate")).toBe(false);
  expect(continueButton.disabled).toBe(true);
  const unavailableStart = view.getByRole<HTMLButtonElement>("button", {
    name: /November 1st, 2026/i,
  });
  expect(
    unavailableStart.disabled ||
      unavailableStart.getAttribute("aria-disabled") === "true"
  ).toBe(true);
  fireEvent.click(unavailableStart);
  expect(continueButton.disabled).toBe(true);
  fireEvent.click(view.getByRole("button", { name: /November 2nd, 2026/i }));
  expect(continueButton.disabled).toBe(false);
  fireEvent.click(continueButton);
  expect(view.getByText(workstation)).toBeDefined();
});

test.each([false, true])(
  "renewal keeps the fixed start and source with auto renewal selected=%s",
  async (autoRenew) => {
    const renewsPassId = orderIdSchema.make(crypto.randomUUID());
    const requests: unknown[] = [];
    const view = render(
      <QueryProvider>
        <UnlimitedPassCheckout
          {...base}
          autoRenewAvailable
          renewsPassId={renewsPassId}
          initialOptions={{ tier: "open-space", coffee: true }}
          getAvailability={async () => ({
            data: {
              ...availability,
              starts: {
                ...availability.starts,
                "open-space": [openSpaceStart, monitorStart],
              },
            },
          })}
          beginCheckout={async (input) => {
            requests.push(input);
            return {
              data: autoRenew
                ? {
                    ...readyCheckout,
                    autoRenew: true,
                    disclosure: { documents: [], renewal: renewalDisclosure },
                  }
                : readyCheckout,
            };
          }}
        />
      </QueryProvider>
    );
    const continueButton = view.getByRole<HTMLButtonElement>("button", {
      name: /continue/i,
    });
    await waitFor(() => expect(continueButton.disabled).toBe(false));
    expect(
      view.getByRole<HTMLInputElement>("radio", {
        name: m.unlimitedPassCheckoutOneTime({}, { locale }),
      }).checked
    ).toBe(true);
    if (autoRenew) {
      fireEvent.click(
        view.getByRole("radio", {
          name: m.unlimitedPassCheckoutAutoRenew({}, { locale }),
        })
      );
    }
    expect(
      view
        .getByRole("switch", { name: /coffee for 30 days/i })
        .getAttribute("aria-checked")
    ).toBe("true");
    const otherDate = view.getByRole<HTMLButtonElement>("button", {
      name: /November 2nd, 2026/i,
    });
    expect(
      otherDate.disabled || otherDate.getAttribute("aria-disabled") === "true"
    ).toBe(true);
    fireEvent.click(continueButton);
    expect(checkoutUrl().searchParams.get("renew")).toBe(renewsPassId);
    expect(checkoutUrl().searchParams.get("autoRenew")).toBe(
      autoRenew ? "true" : null
    );
    expect(
      view.queryByRole("checkbox", {
        name: m.entryPackCheckoutGift({}, { locale }),
      })
    ).toBeNull();
    fireEvent.click(view.getByRole("button", { name: /continue/i }));
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toMatchObject({
      renewsPassId,
      buyerEmail,
      selection: {
        tier: "open-space",
        coffee: true,
        startDate: openSpaceStart,
      },
    });
    expect(requests[0]).not.toHaveProperty("holderEmail");
    if (autoRenew) expect(requests[0]).toHaveProperty("autoRenew", true);
    else expect(requests[0]).not.toHaveProperty("autoRenew");
  }
);

test("gift Details preserves business billing and Pay asks only for terms", async () => {
  const requests: unknown[] = [];
  const payments: unknown[] = [];
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        beginCheckout={async (input) => {
          requests.push(input);
          return {
            data: {
              status: "ready",
              validFrom: openSpaceStart,
              lastUsableDate: "2026-11-30",
              price: {
                fingerprint: "a".repeat(64),
                subtotal: currencyCZK(418000),
                total: currencyCZK(418000),
                discounts: [],
              },
              disclosure: {
                documents: [
                  {
                    key: "terms-and-conditions",
                    path: "/terms",
                    hash: "one",
                    hashAlgorithm: "sha256",
                  },
                  {
                    key: "operating-rules",
                    path: "/rules",
                    hash: "two",
                    hashAlgorithm: "sha256",
                  },
                ],
                earlyStartRequest: earlyStart,
              },
            },
          };
        }}
        payCheckout={async (input) => {
          payments.push(input);
          return { data: { status: "purchase_error", reason: "unavailable" } };
        }}
      />
    </QueryProvider>
  );
  const continueButton = view.getByRole<HTMLButtonElement>("button", {
    name: /continue/i,
  });
  await waitFor(() => expect(continueButton.disabled).toBe(false));
  fireEvent.click(view.getByRole("switch"));
  fireEvent.click(continueButton);
  fireEvent.click(
    view.getByRole("checkbox", {
      name: m.entryPackCheckoutGift({}, { locale }),
    })
  );
  enterRecipientName(view);
  fireEvent.change(
    view.getByLabelText(m.entryPackCheckoutHolderEmail({}, { locale })),
    {
      target: { value: holderEmail },
    }
  );
  fireEvent.click(
    view.getByRole("switch", {
      name: m.reservationPurposeBusinessLabel({}, { locale }),
    })
  );
  const billingFields = [
    [m.reservationBillingCompanyNameLabel({}, { locale }), "Fixture Company"],
    [m.reservationBillingCompanyIdLabel({}, { locale }), "12345679"],
    [m.reservationBillingAddressLine1Label({}, { locale }), "Fixture Street 1"],
    [m.reservationBillingCityLabel({}, { locale }), "Praha"],
    [m.reservationBillingPostalCodeLabel({}, { locale }), "18000"],
  ] as const;
  for (const [label, value] of billingFields) {
    fireEvent.change(view.getByLabelText(label), {
      target: { value },
    });
  }
  fireEvent.click(
    view.getByRole("button", {
      name: m.reservationSelectionChange({}, { locale }),
    })
  );
  await waitFor(() =>
    expect(
      view.getByRole<HTMLButtonElement>("button", { name: /continue/i })
        .disabled
    ).toBe(false)
  );
  fireEvent.click(view.getByRole("button", { name: /continue/i }));
  expect(
    view.getByLabelText<HTMLInputElement>(
      m.entryPackCheckoutHolderEmail({}, { locale })
    ).value
  ).toBe(holderEmail);
  expect(
    view.getByLabelText<HTMLInputElement>(
      m.reservationBillingCompanyNameLabel({}, { locale }),
      { exact: false }
    ).value
  ).toBe("Fixture Company");

  enterRecipientName(view);
  fireEvent.click(view.getByRole("button", { name: /continue/i }));
  await view.findByRole("button", { name: /pay/i });
  expect(view.queryByText(earlyStart, { exact: false })).toBeNull();
  expect(requests).toEqual([
    expect.objectContaining({
      locale,
      buyerEmail,
      holderEmail,
      recipientName,
      selection: {
        tier: "open-space",
        startDate: openSpaceStart,
        coffee: true,
      },
    }),
  ]);
  expect(view.getAllByRole("checkbox")).toHaveLength(1);
  const pay = view.getByRole<HTMLButtonElement>("button", { name: /pay/i });
  expect(pay.disabled).toBe(true);
  fireEvent.click(view.getByRole("checkbox"));
  fireEvent.click(pay);
  await waitFor(() =>
    expect(payments).toEqual([
      expect.objectContaining({
        accepted: true,
        unlimitedEarlyStartAccepted: false,
        acceptedDocuments: [
          { key: "terms-and-conditions", hash: "one" },
          { key: "operating-rules", hash: "two" },
        ],
        billing: {
          purpose: "business",
          invoice: "required",
          buyer: {
            kind: "business",
            legalName: "Fixture Company",
            companyId: "12345679",
            address: {
              line1: "Fixture Street 1",
              city: "Praha",
              postalCode: "18000",
              country: "CZ",
            },
          },
        },
        displayedPriceFingerprint: "a".repeat(64),
      }),
    ])
  );
});

test.each(["capacity_unavailable", "draft_voided"] as const)(
  "renewal reports the %s dates and keeps its fixed start",
  async (status) => {
    const renewsPassId = orderIdSchema.make(crypto.randomUUID());
    const view = render(
      <QueryProvider>
        <UnlimitedPassCheckout
          {...base}
          renewsPassId={renewsPassId}
          initialDetails={{
            tier: "open-space",
            coffee: false,
            startDate: openSpaceStart,
          }}
          beginCheckout={async () => ({
            data: { status, blockingDates: [monitorStart] },
          })}
        />
      </QueryProvider>
    );
    fireEvent.click(view.getByRole("button", { name: /continue/i }));
    const alert = await view.findByText(
      "Your membership can’t cover Nov 2, 2026 during the extension."
    );
    expect(alert.getAttribute("role")).toBe("alert");
    const { searchParams } = checkoutUrl();
    expect(searchParams.get("renew")).toBe(renewsPassId);
    expect(searchParams.get("startDate")).toBe(openSpaceStart);
  }
);

test.each(["capacity_unavailable", "draft_voided"] as const)(
  "a %s result clears the owned draft and starts a fresh choice",
  async (status) => {
    const existingOrderId = orderIdSchema.make(
      "018f8000-0000-7000-8000-000000000001"
    );
    const requests: Array<{
      orderId: string;
      supersedeOrderIds?: readonly string[];
    }> = [];
    const view = render(
      <QueryProvider>
        <UnlimitedPassCheckout
          {...base}
          initialDetails={{
            tier: "open-space",
            coffee: false,
            startDate: openSpaceStart,
          }}
          draft={{ kind: "resume", orderId: existingOrderId }}
          beginCheckout={async (input) => {
            requests.push(input);
            return {
              data: {
                status,
                blockingDates: [monitorStart],
                retiredPredecessorOrderIds: [existingOrderId],
              },
            };
          }}
        />
      </QueryProvider>
    );
    fireEvent.click(
      view.getByRole("checkbox", {
        name: m.entryPackCheckoutGift({}, { locale }),
      })
    );
    enterRecipientName(view);
    fireEvent.change(
      view.getByLabelText(m.entryPackCheckoutHolderEmail({}, { locale })),
      {
        target: { value: holderEmail },
      }
    );
    fireEvent.click(view.getByRole("button", { name: /continue/i }));
    await waitFor(() =>
      expect(
        view.getByText(/membership can’t cover these dates: Nov 2, 2026/i)
      ).toBeDefined()
    );
    expect(requests).toEqual([
      expect.objectContaining({
        orderId: expect.not.stringMatching(existingOrderId),
        supersedeOrderIds: [existingOrderId],
        holderEmail,
      }),
    ]);
    expect(
      view.getByRole<HTMLButtonElement>("button", { name: /continue/i })
        .disabled
    ).toBe(true);
    const reopenedUrl = checkoutUrl();
    expect(reopenedUrl.searchParams.get("supersedeOrder")).toBeNull();
    expect(reopenedUrl.searchParams.get("submittedOrder")).toBeNull();
    expect(reopenedUrl.searchParams.getAll("predecessorOrder")).toEqual([]);
    expect(reopenedUrl.searchParams.get("order")).toBeNull();
    expect(reopenedUrl.searchParams.get("step")).toBeNull();
    expect(reopenedUrl.pathname).toBe("/en-US/passes/unlimited");
    fireEvent.click(view.getByRole("button", { name: /November 1st, 2026/i }));
    fireEvent.click(view.getByRole("button", { name: /continue/i }));
    enterRecipientName(view);
    fireEvent.click(view.getByRole("button", { name: /continue/i }));
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]?.orderId).not.toBe(requests[0]?.orderId);
    expect(requests[1]?.supersedeOrderIds).toBeUndefined();
  }
);

test("an unknown Continue outcome retries the same draft", async () => {
  const orderIds: string[] = [];
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        initialDetails={{
          tier: "open-space",
          coffee: false,
          startDate: openSpaceStart,
        }}
        beginCheckout={async ({ orderId }) => {
          orderIds.push(orderId);
          throw new Error("Synthetic network failure");
        }}
      />
    </QueryProvider>
  );
  const submit = view.getByRole<HTMLButtonElement>("button", {
    name: /continue/i,
  });
  fireEvent.click(submit);
  await waitFor(() =>
    expect(
      view.getByText(m.actionFailedUnexpectedly({}, { locale }))
    ).toBeDefined()
  );
  fireEvent.click(submit);
  await waitFor(() => expect(orderIds).toHaveLength(2));
  expect(orderIds[1]).toBe(orderIds[0]);
});

test("a reload during Continue retries the committed gift and a date change supersedes it", async () => {
  const response = Promise.withResolvers<{ data: typeof readyCheckout }>();
  const selection = { ...base.initialOptions, startDate: openSpaceStart };
  const openDrafts = new Set<OrderId>();
  const priorOrderId = orderIdSchema.make(crypto.randomUUID());
  openDrafts.add(priorOrderId);
  const beginCheckout = mock(
    async (input: {
      orderId: OrderId;
      supersedeOrderIds?: readonly OrderId[];
      selection: { startDate: string };
      holderEmail?: string;
      recipientName?: string;
    }) => {
      expect(checkoutUrl().searchParams.get("submittedOrder")).toBe(
        input.orderId
      );
      expect(checkoutUrl().search).not.toContain(
        encodeURIComponent(holderEmail)
      );
      expect(decodeURIComponent(checkoutUrl().search)).not.toContain(
        recipientName
      );
      for (const id of input.supersedeOrderIds ?? []) openDrafts.delete(id);
      if (!openDrafts.has(input.orderId)) {
        if (openDrafts.size)
          throw new Error("Fixture draft still holds capacity");
        openDrafts.add(input.orderId);
      }
      if (beginCheckout.mock.calls.length === 1) return response.promise;
      throw new Error("Synthetic network failure");
    }
  );
  const renderCheckout = (
    draft: Parameters<typeof UnlimitedPassCheckout>[0]["draft"]
  ) =>
    render(
      <QueryProvider>
        <UnlimitedPassCheckout
          {...base}
          draft={draft}
          initialDetails={selection}
          getAvailability={async () => ({
            data: {
              ...availability,
              starts: {
                ...availability.starts,
                "open-space": [openSpaceStart, monitorStart],
              },
            },
          })}
          beginCheckout={beginCheckout}
        />
      </QueryProvider>
    );
  const original = renderCheckout({
    kind: "replace",
    orderId: priorOrderId,
    holderEmail,
  });
  enterRecipientName(original);
  fireEvent.click(original.getByRole("button", { name: /continue/i }));
  await waitFor(() => expect(beginCheckout).toHaveBeenCalledTimes(1));
  const submittedId = orderIdSchema.make(
    checkoutUrl().searchParams.get("submittedOrder") ?? ""
  );
  expect(openDrafts).toEqual(new Set([submittedId]));
  const predecessorOrderIds = checkoutUrl()
    .searchParams.getAll("predecessorOrder")
    .map((id) => orderIdSchema.make(id));
  original.unmount();

  const reloaded = renderCheckout({
    kind: "submitted",
    orderId: submittedId,
    predecessorOrderIds,
    holderEmail,
  });
  const submit = () =>
    fireEvent.click(reloaded.getByRole("button", { name: /continue/i }));
  expect(reloaded.getByDisplayValue(holderEmail)).toBeDefined();
  expect(
    reloaded.getByRole<HTMLInputElement>("textbox", {
      name: recipientNameLabel,
    }).value
  ).toBe("");
  enterRecipientName(reloaded);
  submit();
  await waitFor(() =>
    expect(
      reloaded.getByText(m.actionFailedUnexpectedly({}, { locale }))
    ).toBeDefined()
  );
  expect(beginCheckout.mock.calls[1]?.[0]).toMatchObject({
    orderId: submittedId,
    holderEmail,
    recipientName,
    supersedeOrderIds: [priorOrderId],
  });
  expect(openDrafts).toEqual(new Set([submittedId]));

  fireEvent.click(
    reloaded.getByRole("button", {
      name: m.reservationSelectionChange({}, { locale }),
    })
  );
  const newDate = await reloaded.findByRole("button", {
    name: /November 2nd, 2026/i,
  });
  fireEvent.click(newDate);
  expect(checkoutUrl().searchParams.getAll("predecessorOrder")).toEqual([
    submittedId,
    priorOrderId,
  ]);
  submit();
  enterRecipientName(reloaded);
  submit();
  await waitFor(() => expect(beginCheckout).toHaveBeenCalledTimes(3));
  const replacement = beginCheckout.mock.calls[2]?.[0];
  expect(replacement).toMatchObject({
    selection: { startDate: monitorStart },
    holderEmail,
    supersedeOrderIds: [submittedId, priorOrderId],
  });
  expect(replacement?.orderId).not.toBe(submittedId);
  expect(openDrafts).toEqual(new Set([replacement?.orderId]));
  expect(checkoutUrl().searchParams.get("step")).toBe("details");
  await act(async () => response.resolve({ data: readyCheckout }));
  expect(checkoutUrl().searchParams.get("submittedOrder")).toBe(
    replacement?.orderId
  );
  expect(reloaded.queryByRole("button", { name: /pay/i })).toBeNull();
});

test("a linked gift keeps its recipient and original order until Continue succeeds", async () => {
  const orderId = orderIdSchema.make("018f8000-0000-7000-8000-000000000004");
  const response = Promise.withResolvers<{ data: typeof readyCheckout }>();
  const beginCheckout = mock(() => response.promise);
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        initialDetails={{ ...base.initialOptions, startDate: openSpaceStart }}
        initialHandoff={{ token: "opaque", orderId, predecessorOrderIds: [] }}
        draft={{ kind: "resume", orderId, holderEmail }}
        beginCheckout={beginCheckout}
      />
    </QueryProvider>
  );
  expect(view.getByDisplayValue(holderEmail)).toBeDefined();
  const name = elementOf(
    view.getByRole("textbox", {
      name: recipientNameLabel,
    }),
    HTMLInputElement
  );
  fireEvent.change(name, { target: { value: "   " } });
  assert(name.form);
  fireEvent.submit(name.form);
  expect(await view.findByText("Enter the recipient’s name.")).toBeDefined();
  expect(beginCheckout).not.toHaveBeenCalled();

  enterRecipientName(view);
  fireEvent.submit(name.form);
  await waitFor(() =>
    expect(beginCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId,
        holderEmail,
        recipientName,
        handoffToken: "opaque",
      })
    )
  );
  expect(checkoutUrl().searchParams.get("handoff")).toBe("opaque");
  await act(async () => response.resolve({ data: readyCheckout }));
  expect(await view.findByRole("button", { name: /pay/i })).toBeDefined();
  expect(checkoutUrl().searchParams.get("order")).toBe(orderId);
  expect(checkoutUrl().searchParams.get("handoff")).toBeNull();
});

test("a gift can reopen Choose before Continue creates an order", () => {
  const orderId = orderIdSchema.make("018f8000-0000-7000-8000-000000000005");
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        initialDetails={{ ...base.initialOptions, startDate: openSpaceStart }}
        initialHandoff={{ token: "opaque", orderId, predecessorOrderIds: [] }}
        draft={{ kind: "resume", orderId, holderEmail }}
      />
    </QueryProvider>
  );
  fireEvent.click(
    view.getByRole("button", {
      name: m.reservationSelectionChange({}, { locale }),
    })
  );
  const params = checkoutUrl().searchParams;
  expect(params.get("handoff")).toBe("opaque");
  expect(params.get("startDate")).toBe(openSpaceStart);
  expect(params.get("step")).toBeNull();
  expect(params.get("order")).toBeNull();
});

test("an edited gift saves its replacement link before admission and preserves the capacity retry", async () => {
  const orderId = orderIdSchema.make("018f8000-0000-7000-8000-000000000006");
  const predecessorOrderId = orderIdSchema.make(
    "018f8000-0000-7000-8000-000000000007"
  );
  const retryOrderId = orderIdSchema.make(
    "018f8000-0000-7000-8000-000000000008"
  );
  const replacementEmail = testEmailAddress("edited-unlimited-recipient");
  const beginCheckout = mock(
    async (input: {
      orderId: OrderId;
      handoffToken?: string;
      holderEmail?: string;
    }) => {
      if (input.handoffToken === "original") {
        return {
          data: {
            status: "handoff_updated" as const,
            handoff: {
              token: "replacement",
              orderId: input.orderId,
              predecessorOrderIds: [predecessorOrderId, orderId],
            },
          },
        };
      }
      expect(checkoutUrl().searchParams.get("handoff")).toBe("replacement");
      return {
        data: {
          status: "capacity_unavailable" as const,
          blockingDates: [],
          handoff: {
            token: "retry",
            orderId: retryOrderId,
            predecessorOrderIds: [predecessorOrderId],
          },
        },
      };
    }
  );
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        initialDetails={{ ...base.initialOptions, startDate: openSpaceStart }}
        initialHandoff={{
          token: "original",
          orderId,
          predecessorOrderIds: [predecessorOrderId],
        }}
        draft={{ kind: "resume", orderId, holderEmail }}
        beginCheckout={beginCheckout}
      />
    </QueryProvider>
  );
  fireEvent.change(
    view.getByLabelText(m.entryPackCheckoutHolderEmail({}, { locale })),
    {
      target: { value: replacementEmail },
    }
  );
  enterRecipientName(view);
  fireEvent.click(view.getByRole("button", { name: /continue/i }));
  await waitFor(() =>
    expect(checkoutUrl().searchParams.get("handoff")).toBe("retry")
  );
  const replacementOrderId = beginCheckout.mock.calls[0]?.[0].orderId;
  expect(replacementOrderId).not.toBe(orderId);
  expect(beginCheckout.mock.calls.map(([input]) => input)).toEqual([
    expect.objectContaining({
      orderId: replacementOrderId,
      holderEmail: replacementEmail,
      handoffToken: "original",
    }),
    expect.objectContaining({
      orderId: replacementOrderId,
      holderEmail: replacementEmail,
      handoffToken: "replacement",
    }),
  ]);
  expect(checkoutUrl().searchParams.get("order")).toBeNull();
  expect(checkoutUrl().searchParams.get("step")).toBeNull();
});

test("editing Unlimited Details continues to the original order's payment status", async () => {
  const orderId = orderIdSchema.make("018f8000-0000-7000-8000-000000000009");
  const statusPath = `/en-US/reservation/status/${orderId}`;
  const assign = spyOn(window.location, "assign").mockImplementation(() => {});
  const beginCheckout = mock(async () => ({
    data: { status: "status" as const, statusPath },
  }));
  try {
    const view = render(
      <QueryProvider>
        <UnlimitedPassCheckout
          {...base}
          initialDetails={{ ...base.initialOptions, startDate: openSpaceStart }}
          draft={{ kind: "replace", orderId }}
          beginCheckout={beginCheckout}
        />
      </QueryProvider>
    );
    fireEvent.click(view.getByRole("button", { name: /continue/i }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(statusPath));
    expect(beginCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        supersedeOrderId: orderId,
        supersedeOrderIds: [orderId],
      })
    );
  } finally {
    assign.mockRestore();
  }
});

test("retrying an Unlimited draft preserves only unresolved legacy predecessors", async () => {
  const orderId = orderIdSchema.make(crypto.randomUUID());
  const editedOrderId = orderIdSchema.make(crypto.randomUUID());
  const earlierOrderId = orderIdSchema.make(crypto.randomUUID());
  const legacyOrderId = orderIdSchema.make(crypto.randomUUID());
  let retired = [editedOrderId, legacyOrderId];
  const beginCheckout = mock(async (_input: { orderId: OrderId }) => {
    const retiredPredecessorOrderIds = retired;
    retired = [];
    return { data: { ...readyCheckout, retiredPredecessorOrderIds } };
  });
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        initialDetails={{ ...base.initialOptions, startDate: openSpaceStart }}
        draft={{
          kind: "submitted",
          orderId,
          supersedeOrderId: editedOrderId,
          predecessorOrderIds: [editedOrderId, earlierOrderId, legacyOrderId],
          legacyPredecessorOrderIds: [legacyOrderId],
        }}
        beginCheckout={beginCheckout}
      />
    </QueryProvider>
  );
  const proceed = () =>
    fireEvent.click(view.getByRole("button", { name: /continue/i }));
  proceed();
  await view.findByRole("button", { name: /pay/i });
  expect(beginCheckout).toHaveBeenLastCalledWith(
    expect.objectContaining({
      orderId,
      supersedeOrderId: editedOrderId,
      supersedeOrderIds: [editedOrderId, earlierOrderId, legacyOrderId],
      legacyPredecessorOrderIds: [legacyOrderId],
    })
  );
  expect(checkoutUrl().searchParams.get("supersedeOrder")).toBeNull();
  expect(checkoutUrl().searchParams.get("predecessorMode")).toBe("history");
  expect(checkoutUrl().searchParams.has("legacyPredecessorOrder")).toBe(false);
  expect(checkoutUrl().searchParams.getAll("predecessorOrder")).toEqual([
    earlierOrderId,
  ]);
  fireEvent.click(
    view.getByRole("button", {
      name: new RegExp(m.unlimitedPassCheckoutHolder({}, { locale }), "i"),
    })
  );
  proceed();
  await view.findByRole("button", { name: /pay/i });
  expect(beginCheckout).toHaveBeenCalledTimes(2);
  expect(beginCheckout).toHaveBeenLastCalledWith(
    expect.objectContaining({ orderId, supersedeOrderIds: [earlierOrderId] })
  );
  expect(beginCheckout.mock.calls[1]?.[0]).not.toHaveProperty(
    "supersedeOrderId"
  );
  expect(beginCheckout.mock.calls[1]?.[0]).not.toHaveProperty(
    "legacyPredecessorOrderIds"
  );
});

test("Unlimited gift requires a private name and clears it when returning to self-purchase", async () => {
  const beginCheckout = mock(async () => ({ data: readyCheckout }));
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        initialDetails={{ ...base.initialOptions, startDate: openSpaceStart }}
        beginCheckout={beginCheckout}
      />
    </QueryProvider>
  );
  const gift = view.getByRole("checkbox", {
    name: m.entryPackCheckoutGift({}, { locale }),
  });
  expect(view.queryByRole("textbox", { name: recipientNameLabel })).toBeNull();
  fireEvent.click(gift);
  const name = elementOf(
    view.getByRole("textbox", {
      name: recipientNameLabel,
    }),
    HTMLInputElement
  );
  expect(name.required).toBe(true);
  expect(name.hasAttribute("data-ph-mask")).toBe(true);
  expect(name.hasAttribute("data-ph-no-capture")).toBe(true);
  fireEvent.change(
    view.getByLabelText(m.entryPackCheckoutHolderEmail({}, { locale })),
    { target: { value: holderEmail } }
  );
  fireEvent.change(name, { target: { value: "   " } });
  assert(name.form);
  fireEvent.submit(name.form);
  expect(await view.findByText("Enter the recipient’s name.")).toBeDefined();
  expect(beginCheckout).not.toHaveBeenCalled();

  enterRecipientName(view);
  fireEvent.click(gift);
  fireEvent.click(gift);
  expect(
    view.getByRole<HTMLInputElement>("textbox", { name: recipientNameLabel })
      .value
  ).toBe("");
  fireEvent.click(gift);
  fireEvent.click(view.getByRole("button", { name: /continue/i }));
  expect(await view.findByRole("button", { name: /pay/i })).toBeDefined();
  expect(beginCheckout).toHaveBeenCalledWith(
    expect.not.objectContaining({ recipientName })
  );
});

test("holder edits to a reloaded self-purchase retain every uncertain predecessor", async () => {
  const originalId = orderIdSchema.make(crypto.randomUUID());
  const beginCheckout = mock(
    async (_input: {
      orderId: OrderId;
      supersedeOrderIds?: readonly OrderId[];
    }) => {
      throw new Error("Synthetic network failure");
    }
  );
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        initialDetails={{ ...base.initialOptions, startDate: openSpaceStart }}
        draft={{
          kind: "submitted",
          orderId: originalId,
          predecessorOrderIds: [],
          holderEmail: null,
        }}
        beginCheckout={beginCheckout}
      />
    </QueryProvider>
  );
  fireEvent.click(
    view.getByRole("checkbox", {
      name: m.entryPackCheckoutGift({}, { locale }),
    })
  );
  const input = view.getByLabelText(
    m.entryPackCheckoutHolderEmail({}, { locale })
  );
  enterRecipientName(view);
  const submit = view.getByRole("button", { name: /continue/i });
  fireEvent.change(input, {
    target: { value: testEmailAddress("unlimited-replacement-holder") },
  });
  fireEvent.click(submit);
  await waitFor(() =>
    expect(
      view.getByText(m.actionFailedUnexpectedly({}, { locale }))
    ).toBeDefined()
  );
  const firstId = beginCheckout.mock.calls[0]?.[0].orderId;
  expect(checkoutUrl().searchParams.getAll("predecessorOrder")).toEqual([
    originalId,
  ]);

  fireEvent.change(input, {
    target: { value: testEmailAddress("unlimited-second-holder") },
  });
  fireEvent.click(submit);
  await waitFor(() => expect(beginCheckout).toHaveBeenCalledTimes(2));
  expect(beginCheckout.mock.calls[1]?.[0].supersedeOrderIds).toEqual([
    firstId,
    originalId,
  ]);
  expect(checkoutUrl().searchParams.getAll("predecessorOrder")).toEqual([
    firstId,
    originalId,
  ]);
});

test.each([0, unlimitedCheckoutPredecessorLimit])(
  "a holder change after pre-commit reload replaces the committed draft with %i predecessors",
  async (predecessorCount) => {
    const originalId = orderIdSchema.make(crypto.randomUUID());
    const predecessorOrderIds = Array.from({ length: predecessorCount }, () =>
      orderIdSchema.make(crypto.randomUUID())
    );
    const beginCheckout = mock(
      async (input: {
        orderId: OrderId;
        holderEmail?: string;
        supersedeOrderIds?: readonly OrderId[];
      }) => {
        expect(checkoutUrl().searchParams.get("submittedOrder")).toBe(
          input.orderId
        );
        expect(checkoutUrl().searchParams.getAll("predecessorOrder")).toEqual(
          input.supersedeOrderIds ?? []
        );
        return input.orderId === originalId
          ? {
              data: {
                status: "purchase_error" as const,
                reason: "draft-changed",
                retiredPredecessorOrderIds: predecessorOrderIds,
              },
            }
          : { data: readyCheckout };
      }
    );
    const view = render(
      <QueryProvider>
        <UnlimitedPassCheckout
          {...base}
          initialDetails={{ ...base.initialOptions, startDate: openSpaceStart }}
          draft={{
            kind: "submitted",
            orderId: originalId,
            predecessorOrderIds,
          }}
          beginCheckout={beginCheckout}
        />
      </QueryProvider>
    );
    fireEvent.click(
      view.getByRole("checkbox", {
        name: m.entryPackCheckoutGift({}, { locale }),
      })
    );
    enterRecipientName(view);
    fireEvent.change(
      view.getByLabelText(m.entryPackCheckoutHolderEmail({}, { locale })),
      { target: { value: holderEmail } }
    );
    fireEvent.click(view.getByRole("button", { name: /continue/i }));
    expect(await view.findByRole("button", { name: /pay/i })).toBeDefined();
    expect(beginCheckout).toHaveBeenCalledTimes(2);
    expect(beginCheckout.mock.calls[0]?.[0]).toMatchObject({
      orderId: originalId,
      holderEmail,
    });
    expect(beginCheckout.mock.calls[0]?.[0].supersedeOrderIds ?? []).toEqual(
      predecessorOrderIds
    );
    expect(beginCheckout.mock.calls[1]?.[0]).toMatchObject({
      holderEmail,
      supersedeOrderIds: [originalId],
    });
    expect(beginCheckout.mock.calls[1]?.[0].orderId).not.toBe(originalId);
  }
);

test("a failed Continue frees only acknowledged predecessor slots and preserves the current draft", async () => {
  const orderId = orderIdSchema.make(crypto.randomUUID());
  const predecessorOrderIds = Array.from(
    { length: unlimitedCheckoutPredecessorLimit },
    () => orderIdSchema.make(crypto.randomUUID())
  );
  const unresolved = predecessorOrderIds.at(-1);
  assert(unresolved);
  const beginCheckout = mock(async (_input: { orderId: OrderId }) => ({
    data: {
      status: "purchase_error" as const,
      reason: "holds-unavailable",
      retiredPredecessorOrderIds: predecessorOrderIds.slice(0, -1),
    },
  }));
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        initialDetails={{ ...base.initialOptions, startDate: openSpaceStart }}
        draft={{ kind: "submitted", orderId, predecessorOrderIds }}
        beginCheckout={beginCheckout}
      />
    </QueryProvider>
  );
  fireEvent.click(view.getByRole("button", { name: /continue/i }));
  await view.findByText(m.actionFailedUnexpectedly({}, { locale }));
  expect(checkoutUrl().searchParams.get("submittedOrder")).toBe(orderId);
  expect(checkoutUrl().searchParams.getAll("predecessorOrder")).toEqual([
    unresolved,
  ]);
  fireEvent.click(view.getByRole("button", { name: /continue/i }));
  await waitFor(() => expect(beginCheckout).toHaveBeenCalledTimes(2));
  expect(beginCheckout).toHaveBeenLastCalledWith(
    expect.objectContaining({ orderId, supersedeOrderIds: [unresolved] })
  );
});

test("Details cannot hand off another selection while Begin is creating holds", async () => {
  const response = Promise.withResolvers<{
    data: { status: "purchase_error"; reason: "unavailable" };
  }>();
  const beginCheckout = mock(() => response.promise);
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        initialDetails={{
          tier: "open-space",
          coffee: false,
          startDate: openSpaceStart,
        }}
        beginCheckout={beginCheckout}
      />
    </QueryProvider>
  );
  const submit = view.getByRole<HTMLButtonElement>("button", {
    name: /continue/i,
  });
  fireEvent.click(submit);
  await waitFor(() => expect(beginCheckout).toHaveBeenCalledTimes(1));
  expect(
    view.queryByRole("button", { name: /space and start date/i })
  ).toBeNull();
  expect(
    view.getByRole<HTMLButtonElement>("button", {
      name: m.reservationSelectionChange({}, { locale }),
    }).disabled
  ).toBe(true);

  const form = submit.form;
  if (!form) throw new Error("Continue is missing its form");
  fireEvent.submit(form);
  expect(beginCheckout).toHaveBeenCalledTimes(1);
  response.resolve({
    data: { status: "purchase_error", reason: "unavailable" },
  });
  await waitFor(() =>
    expect(
      view.getByRole("button", { name: /space and start date/i })
    ).toBeDefined()
  );
});

test("later calendar months load their own authoritative availability", async () => {
  const futureMonth = plainDateStringSchema.make("2027-02-01");
  const futureStart = plainDateStringSchema.make("2027-02-10");
  const getAvailability = mock(async ({ startsOn }: { startsOn?: string }) => ({
    data: {
      ...availability,
      starts: {
        ...availability.starts,
        "open-space": startsOn === futureMonth ? [futureStart] : [],
      },
    },
  }));
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        initialStartDate={futureStart}
        initialBounds={{
          today,
          lastStartDate: plainDateStringSchema.make("2027-04-25"),
        }}
        getAvailability={getAvailability}
      />
    </QueryProvider>
  );
  await waitFor(() =>
    expect(
      view.getByRole<HTMLButtonElement>("button", { name: /continue/i })
        .disabled
    ).toBe(false)
  );
  expect(getAvailability).toHaveBeenCalledWith({
    locale,
    startsOn: futureMonth,
  });
  fireEvent.click(view.getByRole("button", { name: /next month/i }));
  await waitFor(() =>
    expect(getAvailability).toHaveBeenCalledWith({
      locale,
      startsOn: "2027-03-01",
    })
  );
  expect(
    view.getByRole<HTMLButtonElement>("button", { name: /continue/i }).disabled
  ).toBe(true);
});

test("a replaced purchase says so at Pay and can only start again", async () => {
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        initialDetails={{ ...base.initialOptions, startDate: openSpaceStart }}
        beginCheckout={async () => ({ data: readyCheckout })}
        payCheckout={async () => ({
          data: {
            status: "purchase_error",
            reason: "holds-unavailable",
            replacedByNewerPurchase: true,
          },
        })}
      />
    </QueryProvider>
  );
  fireEvent.click(view.getByRole("button", { name: /continue/i }));
  const pay = await view.findByRole("button", { name: /pay/i });
  fireEvent.click(view.getByRole("checkbox"));
  fireEvent.click(pay);
  await view.findByText(m.unlimitedPassCheckoutReplaced({}, { locale }));
  expect(view.queryByRole("button", { name: /pay/i })).toBeNull();
  fireEvent.click(
    view.getByRole("button", {
      name: m.entryPackCheckoutRefreshQuote({}, { locale }),
    })
  );
  expect(view.getByRole("button", { name: /continue/i })).toBeDefined();
});

test("Refresh quote from first Pay carries the existing order into the next Continue", async () => {
  const selection = { ...base.initialOptions, startDate: openSpaceStart };
  const beginCheckout = mock(
    async (_input: {
      orderId: OrderId;
      supersedeOrderIds?: readonly OrderId[];
    }) => ({
      data: readyCheckout,
    })
  );
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        initialDetails={selection}
        beginCheckout={beginCheckout}
        payCheckout={async () => ({
          data: { status: "purchase_error", reason: "quote-expired" },
        })}
      />
    </QueryProvider>
  );
  fireEvent.click(view.getByRole("button", { name: /continue/i }));
  const pay = await view.findByRole("button", { name: /pay/i });
  fireEvent.click(view.getByRole("checkbox"));
  fireEvent.click(pay);
  fireEvent.click(
    await view.findByRole("button", {
      name: m.entryPackCheckoutRefreshQuote({}, { locale }),
    })
  );
  const originalId = beginCheckout.mock.calls[0]?.[0].orderId;
  expect(checkoutUrl().searchParams.getAll("predecessorOrder")).toEqual([
    originalId,
  ]);
  expect(view.queryByRole("button", { name: /pay/i })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: /continue/i }));
  await waitFor(() => expect(beginCheckout).toHaveBeenCalledTimes(2));
  expect(beginCheckout.mock.calls[1]?.[0].orderId).not.toBe(originalId);
  expect(beginCheckout.mock.calls[1]?.[0].supersedeOrderIds).toEqual([
    originalId,
  ]);
});

test.each(["Details", "sign-in"] as const)(
  "Pay preserves an unacknowledged predecessor on return through %s",
  async (destination) => {
    const orderId = orderIdSchema.make(crypto.randomUUID());
    const predecessorOrderIds = [orderIdSchema.make(crypto.randomUUID())];
    const assign = spyOn(window.location, "assign").mockImplementation(
      () => {}
    );
    try {
      const view = render(
        <QueryProvider>
          <UnlimitedPassCheckout
            {...base}
            initialDetails={{
              ...base.initialOptions,
              startDate: openSpaceStart,
            }}
            draft={{ kind: "submitted", orderId, predecessorOrderIds }}
            beginCheckout={async () => ({
              data: { ...readyCheckout, retiredPredecessorOrderIds: [] },
            })}
            payCheckout={async () => ({ data: { status: "signed_out" } })}
          />
        </QueryProvider>
      );
      fireEvent.click(view.getByRole("button", { name: /continue/i }));
      const pay = await view.findByRole("button", { name: /pay/i });
      let url: URL;
      if (destination === "Details") {
        fireEvent.click(
          view.getByRole("button", {
            name: new RegExp(
              m.unlimitedPassCheckoutHolder({}, { locale }),
              "i"
            ),
          })
        );
        url = checkoutUrl();
      } else {
        fireEvent.click(view.getByRole("checkbox"));
        fireEvent.click(pay);
        await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
        const assignedUrl = assign.mock.calls[0]?.[0];
        assert(assignedUrl);
        const signIn = new URL(assignedUrl, "https://deskohub.example");
        const returnTo = signIn.searchParams.get("returnTo");
        assert(returnTo);
        url = new URL(returnTo, signIn.origin);
      }
      expect(url.searchParams.get("step")).toBe("details");
      expect(url.searchParams.get("submittedOrder")).toBe(orderId);
      expect(url.searchParams.getAll("predecessorOrder")).toEqual(
        predecessorOrderIds
      );
    } finally {
      assign.mockRestore();
    }
  }
);

test("Refresh quote at the predecessor limit clears a voided draft and lets the buyer select a new date", async () => {
  const orderId = orderIdSchema.make(crypto.randomUUID());
  const predecessorOrderIds = Array.from(
    { length: unlimitedCheckoutPredecessorLimit },
    () => orderIdSchema.make(crypto.randomUUID())
  );
  const unresolvedPredecessor = predecessorOrderIds.at(-1);
  assert(unresolvedPredecessor);
  let cutoffReached = false;
  const beginCheckout = mock(async (input: { orderId: OrderId }) =>
    cutoffReached && input.orderId === orderId
      ? {
          data: {
            status: "draft_voided" as const,
            blockingDates: [openSpaceStart],
            retiredPredecessorOrderIds: predecessorOrderIds.slice(0, -1),
          },
        }
      : { data: { ...readyCheckout, retiredPredecessorOrderIds: [] } }
  );
  const view = render(
    <QueryProvider>
      <UnlimitedPassCheckout
        {...base}
        initialDetails={{ ...base.initialOptions, startDate: openSpaceStart }}
        draft={{ kind: "submitted", orderId, predecessorOrderIds }}
        beginCheckout={beginCheckout}
        getAvailability={async () => ({
          data: {
            ...availability,
            starts: { ...availability.starts, "open-space": [monitorStart] },
          },
        })}
        payCheckout={async () => ({
          data: { status: "purchase_error", reason: "quote-expired" },
        })}
      />
    </QueryProvider>
  );
  fireEvent.click(view.getByRole("button", { name: /continue/i }));
  const pay = await view.findByRole("button", { name: /pay/i });
  fireEvent.click(view.getByRole("checkbox"));
  fireEvent.click(pay);
  fireEvent.click(
    await view.findByRole("button", {
      name: m.entryPackCheckoutRefreshQuote({}, { locale }),
    })
  );
  expect(checkoutUrl().searchParams.get("submittedOrder")).toBe(orderId);
  expect(checkoutUrl().searchParams.getAll("predecessorOrder")).toEqual(
    predecessorOrderIds
  );
  cutoffReached = true;
  fireEvent.click(view.getByRole("button", { name: /continue/i }));
  await view.findByText(/membership can’t cover these dates: Nov 1, 2026/i);
  expect(beginCheckout).toHaveBeenLastCalledWith(
    expect.objectContaining({ orderId, supersedeOrderIds: predecessorOrderIds })
  );
  expect(checkoutUrl().searchParams.get("submittedOrder")).toBeNull();
  expect(checkoutUrl().searchParams.getAll("predecessorOrder")).toEqual([
    unresolvedPredecessor,
  ]);
  fireEvent.click(
    await view.findByRole("button", { name: /November 2nd, 2026/i })
  );
  fireEvent.click(view.getByRole("button", { name: /continue/i }));
  fireEvent.click(view.getByRole("button", { name: /continue/i }));
  await view.findByRole("button", { name: /pay/i });
  expect(beginCheckout).toHaveBeenCalledTimes(3);
  expect(beginCheckout).toHaveBeenLastCalledWith(
    expect.objectContaining({
      orderId: expect.not.stringMatching(orderId),
      selection: { ...base.initialOptions, startDate: monitorStart },
      supersedeOrderIds: [unresolvedPredecessor],
    })
  );
});

test("an expired status-originated payment retry returns to that same order", async () => {
  const orderId = orderIdSchema.make("018f8000-0000-7000-8000-000000000002");
  const replace = spyOn(window.location, "replace").mockImplementation(
    () => {}
  );
  try {
    const view = render(
      <QueryProvider>
        <UnlimitedPassCheckout
          {...base}
          initialPayment={{
            orderId,
            selection: {
              tier: "open-space",
              coffee: false,
              startDate: openSpaceStart,
            },
            state: {
              priorPaymentAttemptId: paymentAttemptIdSchema.make(
                "018f8000-0000-7000-8000-000000000003"
              ),
              validFrom: openSpaceStart,
              lastUsableDate: "2026-11-30",
              billing: { purpose: "personal", invoice: "none" },
              disclosure: { documents: [] },
              price: {
                fingerprint: "a".repeat(64),
                subtotal: currencyCZK(349000),
                total: currencyCZK(349000),
                discounts: [],
              },
            },
          }}
          payCheckout={async () => ({
            data: { status: "purchase_error", reason: "quote-expired" },
          })}
        />
      </QueryProvider>
    );
    fireEvent.click(view.getByRole("checkbox"));
    fireEvent.click(view.getByRole("button", { name: /pay/i }));
    await waitFor(() =>
      expect(replace).toHaveBeenCalledWith(
        `/en-US/reservation/status/${orderId}`
      )
    );
  } finally {
    replace.mockRestore();
  }
});

test("desktop final-month view loads the preceding visible month and lets the buyer choose it", async () => {
  const aprilStart = plainDateStringSchema.make("2027-04-15");
  const marchStart = plainDateStringSchema.make("2027-03-15");
  let isWide = false;
  const media = window.matchMedia("(min-width: 64rem)");
  Object.defineProperty(media, "matches", { get: () => isWide });
  const matchMedia = spyOn(window, "matchMedia").mockReturnValue(media);
  const getAvailability = mock(async ({ startsOn }: { startsOn?: string }) => ({
    data: {
      ...availability,
      starts: {
        ...availability.starts,
        "open-space":
          startsOn === "2027-03-01" ? [marchStart, aprilStart] : [aprilStart],
      },
    },
  }));
  try {
    const view = render(
      <QueryProvider>
        <UnlimitedPassCheckout
          {...base}
          initialStartDate={aprilStart}
          initialBounds={{
            today,
            lastStartDate: plainDateStringSchema.make("2027-04-25"),
          }}
          getAvailability={getAvailability}
        />
      </QueryProvider>
    );
    await waitFor(() =>
      expect(
        view.getByRole<HTMLButtonElement>("button", { name: /continue/i })
          .disabled
      ).toBe(false)
    );
    expect(getAvailability).toHaveBeenCalledWith({
      locale,
      startsOn: "2027-04-01",
    });

    act(() => {
      isWide = true;
      media.dispatchEvent(new Event("change"));
    });
    await waitFor(() =>
      expect(getAvailability).toHaveBeenCalledWith({
        locale,
        startsOn: "2027-03-01",
      })
    );
    const marchDay = () =>
      view.getByRole<HTMLButtonElement>("button", {
        name: /March 15th, 2027/i,
      });
    await waitFor(() => {
      expect(marchDay().disabled).toBe(false);
      expect(marchDay().getAttribute("aria-disabled")).not.toBe("true");
    });
    fireEvent.click(marchDay());
    await waitFor(() =>
      expect(checkoutUrl().searchParams.get("startDate")).toBe(marchStart)
    );
    fireEvent.click(view.getByRole("button", { name: /continue/i }));
    const detailsUrl = checkoutUrl();
    expect(detailsUrl.searchParams.get("startDate")).toBe(marchStart);
    expect(detailsUrl.searchParams.get("step")).toBe("details");
  } finally {
    matchMedia.mockRestore();
  }
});
