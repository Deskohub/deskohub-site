import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { defaultReservationBillingSelection } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import type { ReservationExistingCustomerForm } from "@deskohub/workspace-domain/features/reservation/reservation-existing-customer";
import { Schema } from "effect";
import { type ComponentProps, type ReactNode, useState } from "react";
import { useForm } from "react-hook-form";
import { mockBrowserAccountSession } from "@/features/account/account-session.test-utils";
import type { SiteToolReservationForm } from "@/features/agent-tools/webmcp/use-prepare-reservation-site-tool";
import { discountIdSchema } from "@/features/discounts/contracts";
import { m } from "@/features/i18n";
import { orderIdSchema } from "@/features/order";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";
import { Input } from "@/shared/components/ui/input";
import { formatMoney } from "@/shared/money/money";
import { elementOf } from "@/shared/testing/dom-element.test-utils";
import { workspaceRouterRefresh } from "@/shared/testing/workspace-component-module-mocks";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import type {
  ReservationExistingBooking,
  useReservationCheckout,
} from "./use-reservation-checkout";

const adaEmail = testEmailAddress("ada");
const graceEmail = testEmailAddress("grace");

type CheckoutDetails = Parameters<
  ReturnType<typeof useReservationCheckout>["startCheckout"]
>[0];

const startCheckout = mock(
  async (_details: CheckoutDetails) =>
    ({ status: "error", message: "Started" }) as const
);
const verifyEmail = mock();
const capturePrePaymentOutcome = mock((_outcome: string) => undefined);
const clearRepeatedBooking = mock(() => undefined);
const clearSubmissionError = mock(() => undefined);
const setSubmissionError = mock((_message: string) => undefined);
const clearEmailVerificationError = mock(() => undefined);
let initialStep: "selection" | "contact" = "contact";
let checkoutState: {
  hasPreparedPayRedirect?: boolean;
  isPreparingCheckout?: boolean;
  isSubmittingCheckout?: boolean;
  preparedCheckout?: unknown;
  repeatedBooking?: ReservationExistingBooking;
  submissionError?: string;
} = {};
let emailVerificationState: { error?: string; isVerifying?: boolean } = {};
let siteTool: SiteToolReservationForm | undefined;

let refuseOffer: Parameters<typeof useReservationCheckout>[0]["onOfferRefused"];
let prepareHold:
  | Parameters<typeof useReservationCheckout>[0]["onHoldPrepared"]
  | undefined;

mockBrowserAccountSession();
mock.module("./use-reservation-checkout", () => ({
  useReservationCheckout: ({
    onHoldPrepared,
    onOfferRefused,
  }: Parameters<typeof useReservationCheckout>[0]) => {
    refuseOffer = onOfferRefused;
    prepareHold = onHoldPrepared;
    return {
      capturePrePaymentOutcome,
      clearRepeatedBooking,
      clearSubmissionError,
      hasPreparedPayRedirect: false,
      isPreparingCheckout: false,
      isSubmittingCheckout: false,
      preparedCheckout: undefined,
      setSubmissionError,
      startCheckout,
      submissionError: undefined,
      ...checkoutState,
    };
  },
}));

mock.module("./use-checkout-email-verification", () => ({
  useCheckoutEmailVerification: () => ({
    clearError: clearEmailVerificationError,
    error: undefined,
    isVerifying: false,
    verify: verifyEmail,
    ...emailVerificationState,
  }),
}));

// The site tool's form is the same submission path the button takes; tests
// call it directly to read each submission's outcome.
mock.module(
  "@/features/agent-tools/webmcp/use-prepare-reservation-site-tool",
  () => ({
    usePrepareReservationSiteTool: (form: SiteToolReservationForm) => {
      siteTool = form;
    },
  })
);

// The step lives in the URL; the component test keeps it in state.
mock.module("./use-reservation-checkout-step", () => ({
  useReservationCheckoutStep: () => {
    const [step, setStep] = useState(initialStep);
    return { goTo: setStep, step };
  },
}));

// React DOM detects input events when it loads, so the DOM must exist first.
registerWorkspaceComponentTestEnv();
const { act, cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react/pure"
);
const { ReservationCheckoutForm } = await import("./reservation-checkout-form");
const { DateInput } = await import("@/shared/components/date-time/date-input");

type HarnessValues = {
  readonly billing: {
    readonly purpose: "personal";
    readonly invoice: "none";
  };
  readonly date: string;
  readonly email: string;
  readonly emailConfirmation?: string;
  readonly marketingConsent: boolean;
  readonly name: string;
  readonly phone: string;
};

type CheckoutFormProps = ComponentProps<typeof ReservationCheckoutForm>;

const selectionSummary = {
  reservationTitle: "Open Space",
  rows: [{ label: "Date", value: "Tuesday, October 20, 2026" }],
};

function Harness({
  advertisedPrice,
  availability = { isPending: false },
  checkoutCustomer = { status: "signed-out" },
  date = "2026-10-20",
  fromSearchParams = () => undefined,
  requiresName = false,
  selectionField,
  space,
  values,
}: {
  /** Validates the name with a resolver, as a family's schema does. */
  readonly requiresName?: boolean;
  readonly fromSearchParams?: CheckoutFormProps["selection"]["fromSearchParams"];
  readonly advertisedPrice: Pick<
    CheckoutFormProps["advertisedPrice"],
    "isError" | "token" | "sale" | "total"
  > &
    Partial<Pick<CheckoutFormProps["advertisedPrice"], "isFetching" | "retry">>;
  readonly availability?: CheckoutFormProps["availability"];
  readonly checkoutCustomer?: CheckoutFormProps["checkoutCustomer"];
  readonly date?: string;
  /** Another field of the space's step, beside the date. */
  readonly selectionField?: ReactNode;
  readonly space?: CheckoutFormProps["space"];
  /** Contact values already in the form, as a restored checkout has them. */
  readonly values?: Partial<HarnessValues> & {
    readonly emailConfirmation?: string;
  };
}) {
  const contact =
    checkoutCustomer.status === "linked"
      ? checkoutCustomer.existingCustomer.contact
      : undefined;
  const form = useForm<HarnessValues>({
    ...(requiresName && {
      resolver: async (values: HarnessValues) =>
        values.name
          ? { values, errors: {} }
          : {
              values: {},
              errors: { name: { type: "required", message: "Enter a name" } },
            },
    }),
    defaultValues: {
      billing: { purpose: "personal", invoice: "none" },
      date,
      email:
        contact?.email ??
        (checkoutCustomer.status === "profile-missing"
          ? checkoutCustomer.email
          : ""),
      marketingConsent: false,
      name: contact?.name ?? "",
      phone: contact?.phone ?? "",
      ...values,
    },
  });

  return (
    <ReservationCheckoutForm
      advertisedPrice={{
        isFetching: false,
        retry: () => undefined,
        ...advertisedPrice,
      }}
      availability={availability}
      checkoutCustomer={checkoutCustomer}
      fields={{
        selection: ["date"],
        emailConfirmation: "emailConfirmation",
        marketingConsent: { name: "marketingConsent", value: true },
      }}
      form={form}
      getReservation={({ email, name, phone }) =>
        makeTestReservation({ email, name, phone })
      }
      locale="en-US"
      onHoldPrepared={() => undefined}
      selectionSummary={selectionSummary}
      selection={{ kind: "cowork", fromSearchParams }}
      space={space}
    >
      <Input
        aria-label="Reservation date"
        {...form.register("date", { required: "Pick a date" })}
      />
      {selectionField}
    </ReservationCheckoutForm>
  );
}

const makeTestReservation = ({
  email,
  name,
  phone,
}: {
  readonly email: string;
  readonly name: string;
  readonly phone: string;
}) => ({
  kind: "cowork" as const,
  date: plainDateStringSchema.make("2026-10-20"),
  entryTier: "open-space" as const,
  coffee: false,
  email: reservationCustomerEmailSchema.make(email),
  name,
  phone,
  billing: defaultReservationBillingSelection,
});

const querySubmitButton = (view: ReturnType<typeof render>) =>
  view.container.querySelector("#reservation-submit");

const getSubmitButton = (view: ReturnType<typeof render>) =>
  elementOf(querySubmitButton(view), HTMLButtonElement);

const queryContinueButton = (view: ReturnType<typeof render>) =>
  view.container.querySelector("#reservation-continue");

const getContinueButton = (view: ReturnType<typeof render>) =>
  elementOf(queryContinueButton(view), HTMLButtonElement);

const queryField = (
  view: ReturnType<typeof render>,
  name: "email" | "emailConfirmation" | "name" | "phone"
) => view.container.querySelector(`input[name="${name}"]`);

const getField = (
  view: ReturnType<typeof render>,
  name: "email" | "emailConfirmation" | "name" | "phone"
) => elementOf(queryField(view, name), HTMLInputElement);

function RetryablePriceHarness() {
  const [price, setPrice] = useState({ isError: true, token: "stale-price" });

  return (
    <Harness
      advertisedPrice={{
        ...price,
        retry: () => setPrice({ isError: false, token: "fresh-price" }),
      }}
    />
  );
}

const money = (value: number) => ({ value, exponent: 2, currency: "CZK" });

const familySale = {
  discounts: [
    {
      discount: {
        id: Schema.decodeUnknownSync(discountIdSchema)("summer-sale"),
        label: "Summer sale",
        adjustment: { kind: "percentage" as const, basisPoints: 5000 },
      },
      subtotalBefore: money(29_000),
      amount: money(14_500),
      subtotalAfter: money(14_500),
    },
  ],
  productLabel: "Open Space",
};

const existingCustomer: ReservationExistingCustomerForm = {
  contact: {
    name: "Ada Lovelace",
    email: adaEmail,
    phone: "+420777777777",
  },
  hasMarketingConsent: false,
  initialMode: "account",
  otherContact: {
    name: "Grace Hopper",
    email: graceEmail,
    phone: "+420606060606",
  },
};

const linked = (overrides: Partial<ReservationExistingCustomerForm> = {}) => ({
  status: "linked" as const,
  existingCustomer: { ...existingCustomer, ...overrides },
  replacesTypedContact: false,
});

const signedPrice = { isError: false, token: "signed-price" } as const;

const getMarketingConsentCheckbox = (view: ReturnType<typeof render>) =>
  view.container.querySelector("#reservation-marketing-consent");

const en = { locale: "en-US" } as const;

describe("ReservationCheckoutForm", () => {
  afterEach(() => {
    cleanup();
    startCheckout.mockClear();
    verifyEmail.mockClear();
    capturePrePaymentOutcome.mockClear();
    clearSubmissionError.mockClear();
    setSubmissionError.mockClear();
    clearEmailVerificationError.mockClear();
    workspaceRouterRefresh.mockClear();
    initialStep = "contact";
    checkoutState = {};
    emailVerificationState = {};
    siteTool = undefined;
    refuseOffer = undefined;
    prepareHold = undefined;
  });

  afterAll(async () => {
    await unregisterWorkspaceComponentTestEnv();
  });

  describe("choosing the space", () => {
    test("continues to the contact details with the selection summarized and kept", async () => {
      initialStep = "selection";
      const view = render(<Harness advertisedPrice={signedPrice} />);

      expect(
        (view.getByLabelText("Reservation date").closest("[hidden]") ??
          null) === null
      ).toBe(true);
      expect(querySubmitButton(view)).toBeNull();
      expect(view.queryByText("Open Space")).toBeNull();

      await act(async () => {
        fireEvent.click(getContinueButton(view));
      });

      await waitFor(() => expect(querySubmitButton(view)).not.toBeNull());
      expect(view.getByText("Open Space")).toBeDefined();
      expect(view.getByText("Tuesday, October 20, 2026")).toBeDefined();
      expect(
        view.getByLabelText("Reservation date").closest("[hidden]")
      ).not.toBeNull();

      fireEvent.click(
        view.getByRole("button", {
          name: m.reservationSelectionChange({}, en),
        })
      );
      expect(queryContinueButton(view)).not.toBeNull();
      expect(
        elementOf(view.getByLabelText("Reservation date"), HTMLInputElement)
          .value
      ).toBe("2026-10-20");
    });

    test("moves focus to the heading of the step it changes to", async () => {
      initialStep = "selection";
      const view = render(<Harness advertisedPrice={signedPrice} />);
      const focusedHeading = () =>
        document.activeElement?.tagName === "H2"
          ? document.activeElement.textContent
          : undefined;
      // Opening the page leaves the focus alone.
      expect(focusedHeading()).toBeUndefined();

      getContinueButton(view).focus();
      fireEvent.click(getContinueButton(view));
      await waitFor(() =>
        expect(focusedHeading()).toBe(m.checkoutOrderStepContact({}, en))
      );

      fireEvent.click(
        view.getByRole("button", { name: m.reservationSelectionChange({}, en) })
      );
      await waitFor(() =>
        expect(focusedHeading()).toBe(m.checkoutOrderStepChooseSpace({}, en))
      );
    });

    test("stays on the space while the selection is incomplete", async () => {
      initialStep = "selection";
      const view = render(<Harness advertisedPrice={signedPrice} date="" />);

      await act(async () => {
        fireEvent.click(getContinueButton(view));
      });

      expect(querySubmitButton(view)).toBeNull();
      expect(queryContinueButton(view)).not.toBeNull();
    });

    test("blocks continuing and explains why when availability could not be confirmed", () => {
      initialStep = "selection";
      const availabilityError = m.reservationAvailabilityError({}, en);
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          availability={{
            isPending: false,
            unavailableMessage: availabilityError,
          }}
        />
      );

      expect(view.getByText(availabilityError)).toBeDefined();
      expect(getContinueButton(view).disabled).toBe(true);
      expect(
        getContinueButton(view).getAttribute("data-reservation-unavailable")
      ).toBe("true");
    });

    test("stays on the space while a date field holds an entry it can't take", async () => {
      initialStep = "selection";
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          selectionField={<DateInput label="Second date" locale="en-US" />}
        />
      );
      const secondDate = view.getByRole("combobox", { name: "Second date" });

      fireEvent.change(secondDate, { target: { value: "next friday" } });
      await act(async () => {
        fireEvent.click(getContinueButton(view));
      });

      expect(querySubmitButton(view)).toBeNull();
      expect(document.activeElement).toBe(secondDate);

      fireEvent.change(secondDate, { target: { value: "10/21/2026" } });
      await act(async () => {
        fireEvent.click(getContinueButton(view));
      });
      await waitFor(() => expect(querySubmitButton(view)).not.toBeNull());
    });

    test("books without the hidden space's fields holding the booking up", async () => {
      // The date the field holds is one its bounds no longer allow, as when
      // the clock moves past it during the contact step; the form's own
      // validation decides the booking.
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          checkoutCustomer={linked()}
          selectionField={
            <DateInput
              defaultValue="2026-10-20"
              label="Second date"
              locale="en-US"
              minimum="2026-10-21"
            />
          }
        />
      );

      fireEvent.click(getSubmitButton(view));
      await waitFor(() => expect(startCheckout).toHaveBeenCalledTimes(1));
    });

    test.each([
      { name: "somebody else took the place", unavailableMessage: "Taken" },
      {
        name: "availability could not be confirmed",
        unavailableMessage: m.reservationAvailabilityError({}, en),
      },
    ])(
      "blocks the customer's own earlier choice on the contact step once $name",
      async ({ unavailableMessage }) => {
        const harness = (availability: CheckoutFormProps["availability"]) => (
          <Harness
            advertisedPrice={signedPrice}
            availability={availability}
            checkoutCustomer={linked()}
          />
        );
        const view = render(harness({ isPending: false }));
        act(() => prepareHold?.("held"));
        // The server leaves their own booking out, so the place reads as free.
        view.rerender(harness({ isPending: false }));
        expect(getSubmitButton(view).disabled).toBe(false);

        view.rerender(harness({ isPending: false, unavailableMessage }));

        expect(view.getAllByText(unavailableMessage)).not.toBeEmpty();
        expect(getSubmitButton(view).disabled).toBe(true);
        await act(async () => {
          fireEvent.submit(
            elementOf(view.container.querySelector("form"), HTMLFormElement)
          );
        });
        expect(startCheckout).not.toHaveBeenCalled();
      }
    );

    test("returns to the space when the selection went stale before submitting", async () => {
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          checkoutCustomer={linked()}
          date=""
        />
      );

      await act(async () => {
        fireEvent.click(getSubmitButton(view));
      });

      await waitFor(() => expect(queryContinueButton(view)).not.toBeNull());
      expect(startCheckout).not.toHaveBeenCalled();
    });
  });

  test("re-enables submission once a failed advertised price is retried", async () => {
    const view = render(<RetryablePriceHarness />);

    expect(view.getByRole("alert").textContent).toContain(
      m.reservationAdvertisedPriceError({}, en)
    );
    expect(getSubmitButton(view).disabled).toBe(true);

    await act(async () => {
      fireEvent.click(
        view.getByRole("button", {
          name: m.reservationAdvertisedPriceRetry({}, en),
        })
      );
    });

    expect(view.queryByRole("alert")).toBeNull();
    expect(getSubmitButton(view).disabled).toBe(false);
  });

  test("presents an advertised sale once around the whole form", () => {
    const view = render(
      <Harness advertisedPrice={{ ...signedPrice, sale: familySale }} />
    );

    const saleCard = view.container.querySelector(
      '[data-reservation-sale="active"]'
    );
    expect(saleCard?.contains(getSubmitButton(view))).toBe(true);
    expect(
      view.container.querySelectorAll("[data-reservation-sale-banner]")
    ).toHaveLength(1);
    const saleDiscount = saleCard?.querySelector(
      '[data-reservation-sale-discount="summer-sale"]'
    );
    expect(saleDiscount?.textContent).toBe("Summer sale -50%");
    expect(
      view.getByRole("button", {
        name: m.checkoutSummaryDiscountDetailsTrigger(
          { product: "Open Space" },
          en
        ),
      })
    ).toBeDefined();
  });

  describe("signed out", () => {
    test("verifies the email with the typed contact instead of booking", async () => {
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          values={{
            name: "Ada Lovelace",
            email: adaEmail,
            phone: "+420777777777",
          }}
        />
      );

      expect(
        view.getByText(m.reservationContactVerificationHint({}, en))
      ).toBeDefined();
      expect(
        view.getByRole("link", { name: "Sign in" }).getAttribute("href")
      ).toContain("/en-US/auth/sign-in?returnTo=");

      fireEvent.click(elementOf(getMarketingConsentCheckbox(view), Element));
      await act(async () => {
        fireEvent.click(getSubmitButton(view));
      });

      await waitFor(() => expect(verifyEmail).toHaveBeenCalledTimes(1));
      expect(verifyEmail.mock.calls[0]?.[0]).toEqual({
        name: "Ada Lovelace",
        email: adaEmail,
        phone: "+420777777777",
        billing: { purpose: "personal", invoice: "none" },
        marketingConsent: true,
      });
      expect(startCheckout).not.toHaveBeenCalled();
    });
  });

  describe("signed in without a profile", () => {
    test("books with the account email, which can't be changed", async () => {
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          checkoutCustomer={{
            status: "profile-missing",
            email: adaEmail,
            continuesCheckout: false,
          }}
          values={{ name: "Ada Lovelace" }}
        />
      );

      const email = getField(view, "email");
      expect(email.readOnly).toBe(true);
      expect(email.value).toBe(adaEmail);
      expect(getMarketingConsentCheckbox(view)).not.toBeNull();

      await act(async () => {
        fireEvent.click(getSubmitButton(view));
      });

      await waitFor(() => expect(startCheckout).toHaveBeenCalledTimes(1));
      expect(startCheckout.mock.calls[0]?.[0]).toMatchObject({
        customer: "account",
        reservation: { email: adaEmail, name: "Ada Lovelace" },
      });
      expect(verifyEmail).not.toHaveBeenCalled();
    });

    test("continues the verified contact to payment on its own once", async () => {
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          checkoutCustomer={{
            status: "profile-missing",
            email: adaEmail,
            continuesCheckout: true,
          }}
        />
      );

      await waitFor(() => expect(startCheckout).toHaveBeenCalledTimes(1));
      expect(startCheckout.mock.calls[0]?.[0]).toMatchObject({
        customer: "account",
      });
      view.rerender(
        <Harness
          advertisedPrice={signedPrice}
          checkoutCustomer={{
            status: "profile-missing",
            email: adaEmail,
            continuesCheckout: true,
          }}
        />
      );
      expect(startCheckout).toHaveBeenCalledTimes(1);
    });

    test("waits for the price before continuing on its own", async () => {
      const view = render(
        <Harness
          advertisedPrice={{ isError: false, token: undefined }}
          checkoutCustomer={{
            status: "profile-missing",
            email: adaEmail,
            continuesCheckout: true,
          }}
        />
      );

      expect(getSubmitButton(view).disabled).toBe(true);
      expect(startCheckout).not.toHaveBeenCalled();
    });
  });

  describe("signed in with a profile", () => {
    test("books as the account only while the account card is shown", async () => {
      const view = render(
        <Harness advertisedPrice={signedPrice} checkoutCustomer={linked()} />
      );

      fireEvent.click(getSubmitButton(view));
      await waitFor(() => expect(startCheckout).toHaveBeenCalledTimes(1));
      expect(startCheckout.mock.calls[0]?.[0]).toMatchObject({
        customer: "account",
        reservation: { email: adaEmail, name: "Ada Lovelace" },
      });

      fireEvent.click(
        view.getByRole("button", {
          name: m.reservationBookForSomeoneElse({}, en),
        })
      );
      fireEvent.click(getSubmitButton(view));
      await waitFor(() => expect(startCheckout).toHaveBeenCalledTimes(2));
      expect(startCheckout.mock.calls[1]?.[0]).not.toHaveProperty("customer");
      expect(startCheckout.mock.calls[1]?.[0]).toMatchObject({
        reservation: existingCustomer.otherContact,
      });
    });

    const renderSomeoneElse = (emailConfirmation: string) =>
      render(
        <Harness
          advertisedPrice={signedPrice}
          checkoutCustomer={linked({ initialMode: "contact" })}
          values={{ ...existingCustomer.otherContact, emailConfirmation }}
        />
      );

    test("asks someone else's email twice and books nothing while they differ", async () => {
      const view = renderSomeoneElse(adaEmail);

      expect(getField(view, "emailConfirmation")).not.toBeNull();
      await act(async () => {
        fireEvent.click(getSubmitButton(view));
      });

      expect(
        view.getByText(m.contactValidationEmailConfirmationMismatch({}, en))
      ).toBeDefined();
      expect(startCheckout).not.toHaveBeenCalled();
    });

    test("books for someone else once both emails match in any case", async () => {
      const view = renderSomeoneElse(graceEmail.toUpperCase());

      await act(async () => {
        fireEvent.click(getSubmitButton(view));
      });

      await waitFor(() => expect(startCheckout).toHaveBeenCalledTimes(1));
      expect(startCheckout.mock.calls[0]?.[0]).not.toHaveProperty("customer");
      // Someone else's contact is never asked, so no consent is sent.
      expect(startCheckout.mock.calls[0]?.[0]).not.toHaveProperty(
        "marketingConsent"
      );
      expect(startCheckout.mock.calls[0]?.[0]).toMatchObject({
        reservation: { email: graceEmail, name: "Grace Hopper" },
      });
    });

    test("asks an account without marketing consent to opt in, but not for someone else", () => {
      const view = render(
        <Harness advertisedPrice={signedPrice} checkoutCustomer={linked()} />
      );

      expect(getMarketingConsentCheckbox(view)).not.toBeNull();
      fireEvent.click(
        view.getByRole("button", {
          name: m.reservationBookForSomeoneElse({}, en),
        })
      );
      // Consent belongs to the account's own customer.
      expect(getMarketingConsentCheckbox(view)).toBeNull();
    });

    test("hides marketing consent for an account that already gave it", async () => {
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          checkoutCustomer={linked({ hasMarketingConsent: true })}
        />
      );

      expect(getMarketingConsentCheckbox(view)).toBeNull();
      // The hidden checkbox sends no consent fields, which leaves the stored
      // consent as it is.
      fireEvent.click(getSubmitButton(view));
      await waitFor(() => expect(startCheckout).toHaveBeenCalledTimes(1));
      const submitted = startCheckout.mock.calls[0]?.[0];
      expect(submitted).toMatchObject({ customer: "account" });
      expect(submitted).not.toHaveProperty("marketingConsent");
      expect(submitted).not.toHaveProperty("marketingConsentSource");
    });

    test("explains that a verified email's saved profile replaced the typed details", () => {
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          checkoutCustomer={{ ...linked(), replacesTypedContact: true }}
        />
      );

      expect(
        view.getByText(m.reservationExistingProfileNotice({}, en))
      ).toBeDefined();
    });
  });

  describe("what a space adds to its booking", () => {
    const advertised = {
      ...signedPrice,
      sale: familySale,
      total: { amount: money(29_000) },
    };

    test("shows the space's price and no sale of the advertised one, and books under the signed price", async () => {
      const entryPackId = orderIdSchema.make(
        "b53b3c15-9799-45d2-95b5-20f3ef69f3d2"
      );
      const view = render(
        <Harness
          advertisedPrice={advertised}
          checkoutCustomer={linked()}
          space={{
            price: { total: { amount: money(5000) } },
            checkoutExtras: () => ({ entryPackId }),
          }}
        />
      );

      const shown = view.container.textContent;
      expect(shown).toContain(formatMoney(money(5000), "en-US"));
      expect(shown).not.toContain(formatMoney(money(29_000), "en-US"));
      expect(
        view.container.querySelector("[data-reservation-sale-banner]")
      ).toBeNull();

      fireEvent.click(getSubmitButton(view));
      await waitFor(() => expect(startCheckout).toHaveBeenCalledTimes(1));
      expect(startCheckout.mock.calls[0]?.[0]).toMatchObject({
        advertisedPriceToken: "signed-price",
        entryPackId,
      });
    });

    test("keeps the space's details with the contact through the email check", async () => {
      const officeSelection = { kind: "seats", seats: 2 } as const;
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          space={{ contactExtras: () => ({ officeSelection }) }}
          values={{ name: "Ada Lovelace", email: adaEmail }}
        />
      );

      await act(async () => {
        fireEvent.click(getSubmitButton(view));
      });

      await waitFor(() => expect(verifyEmail).toHaveBeenCalledTimes(1));
      expect(verifyEmail.mock.calls[0]?.[0]).toMatchObject({
        email: adaEmail,
        officeSelection,
      });
    });

    test("returns to the selection when checkout refuses the space's offer", () => {
      const onOfferRefused = mock(() => undefined);
      const view = render(
        <Harness advertisedPrice={signedPrice} space={{ onOfferRefused }} />
      );
      expect(querySubmitButton(view)).not.toBeNull();

      act(() => refuseOffer?.({ earlierBookingReleased: true }));

      expect(onOfferRefused).toHaveBeenCalledTimes(1);
      expect(onOfferRefused).toHaveBeenCalledWith({
        earlierBookingReleased: true,
      });
      expect(queryContinueButton(view)).not.toBeNull();
    });

    test("books for nobody else where only the account holder can", () => {
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          checkoutCustomer={linked()}
          space={{ holderOnly: true }}
        />
      );

      expect(
        view.queryByRole("button", {
          name: m.reservationBookForSomeoneElse({}, en),
        })
      ).toBeNull();
    });
  });

  test("offers a retry instead of a form when the account can't be read", async () => {
    const view = render(
      <Harness
        advertisedPrice={signedPrice}
        checkoutCustomer={{ status: "unavailable" }}
      />
    );

    expect(
      view.getByText(m.reservationAccountUnavailableTitle({}, en))
    ).toBeDefined();
    expect(queryField(view, "email")).toBeNull();
    expect(getSubmitButton(view).disabled).toBe(true);

    await act(async () => {
      fireEvent.click(
        view.getByRole("button", {
          name: m.reservationAccountUnavailableRetry({}, en),
        })
      );
    });
    expect(workspaceRouterRefresh).toHaveBeenCalledTimes(1);
  });

  test("points to support instead of a form when the email's profile can't be linked", () => {
    const view = render(
      <Harness
        advertisedPrice={signedPrice}
        checkoutCustomer={{ status: "support-required" }}
      />
    );

    expect(
      view.getByText(m.reservationAccountSupportTitle({}, en))
    ).toBeDefined();
    expect(
      view.getByRole("button", { name: m.reservationSelectionChange({}, en) })
    ).toBeDefined();
    expect(queryField(view, "email")).toBeNull();
    expect(
      view.queryByRole("button", {
        name: m.reservationAccountUnavailableRetry({}, en),
      })
    ).toBeNull();
    expect(
      view.queryByRole("group", { name: m.reservationPurposeLabel({}, en) })
    ).toBeNull();
    expect(view.queryByRole("link", { name: "Privacy Policy" })).toBeNull();
    expect(getMarketingConsentCheckbox(view)).toBeNull();
    expect(querySubmitButton(view)).toBeNull();
  });

  describe("submission outcomes", () => {
    const submit = (marketingConsentSource?: "site_tool") =>
      act(async () => siteTool?.submit(marketingConsentSource));

    test("returns a checkout already prepared without checking again", async () => {
      const prepared = {
        status: "ready",
        redirectUrl: "/en-US/checkout/pay",
        expiresAt: "2099-01-01T00:00:00Z",
      };
      checkoutState = { preparedCheckout: prepared };
      render(
        <Harness
          advertisedPrice={{ isError: false, token: undefined }}
          checkoutCustomer={linked()}
        />
      );

      expect<unknown>(await submit()).toBe(prepared);
      expect(clearSubmissionError).not.toHaveBeenCalled();
      expect(capturePrePaymentOutcome).not.toHaveBeenCalled();
      expect(startCheckout).not.toHaveBeenCalled();
    });

    test("names the invalid fields and returns a stale selection to its step", async () => {
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          checkoutCustomer={linked()}
          date=""
        />
      );

      expect(await submit()).toEqual({
        status: "invalid",
        fields: [{ name: "date", message: "Pick a date" }],
      });
      expect(capturePrePaymentOutcome.mock.calls).toEqual([["validation"]]);
      expect(queryContinueButton(view)).not.toBeNull();
    });

    test("stays on the contact step for an invalid contact field", async () => {
      const view = render(
        <Harness advertisedPrice={signedPrice} requiresName />
      );

      expect(await submit()).toEqual({
        status: "invalid",
        fields: [{ name: "name", message: "Enter a name" }],
      });
      expect(querySubmitButton(view)).not.toBeNull();
      expect(verifyEmail).not.toHaveBeenCalled();
    });

    test("rejects someone else's mismatched email confirmation first", async () => {
      render(
        <Harness
          advertisedPrice={{ isError: false, token: undefined }}
          availability={{ isPending: false, unavailableMessage: "Taken" }}
          checkoutCustomer={linked({ initialMode: "contact" })}
          values={{
            ...existingCustomer.otherContact,
            emailConfirmation: adaEmail,
          }}
        />
      );

      expect(await submit()).toEqual({
        status: "invalid",
        fields: [
          {
            name: "emailConfirmation",
            message: m.contactValidationEmailConfirmationMismatch({}, en),
          },
        ],
      });
      expect(clearSubmissionError).toHaveBeenCalledTimes(1);
      expect(clearEmailVerificationError).toHaveBeenCalledTimes(1);
      expect(capturePrePaymentOutcome.mock.calls).toEqual([["validation"]]);
      expect(setSubmissionError).not.toHaveBeenCalled();
    });

    test("reports a selection that became unavailable before the price", async () => {
      render(
        <Harness
          advertisedPrice={{ isError: false, token: undefined }}
          availability={{ isPending: false, unavailableMessage: "Taken" }}
          checkoutCustomer={linked()}
        />
      );

      expect(await submit()).toEqual({ status: "error", message: "Taken" });
      expect(capturePrePaymentOutcome.mock.calls).toEqual([
        ["availability_changed"],
      ]);
      expect(setSubmissionError.mock.calls).toEqual([["Taken"]]);
      expect(startCheckout).not.toHaveBeenCalled();
    });

    test("fails without a signed price", async () => {
      render(
        <Harness
          advertisedPrice={{ isError: true, token: undefined }}
          checkoutCustomer={linked()}
        />
      );

      const message = m.reservationErrorMessage({}, en);
      expect(await submit()).toEqual({ status: "error", message });
      expect(capturePrePaymentOutcome.mock.calls).toEqual([
        ["transport_error"],
      ]);
      expect(setSubmissionError.mock.calls).toEqual([[message]]);
      expect(startCheckout).not.toHaveBeenCalled();
    });

    test("verifies a signed-out customer's email instead of checking out", async () => {
      render(
        <Harness
          advertisedPrice={signedPrice}
          values={{
            name: "Ada Lovelace",
            email: adaEmail,
            phone: "+420777777777",
          }}
        />
      );

      expect(await submit("site_tool")).toEqual({
        status: "email-verification",
      });
      expect(verifyEmail).toHaveBeenCalledTimes(1);
      expect(startCheckout).not.toHaveBeenCalled();
      expect(capturePrePaymentOutcome).not.toHaveBeenCalled();
    });

    test("labels the consent the site tool gave and returns the started checkout", async () => {
      render(
        <Harness
          advertisedPrice={signedPrice}
          checkoutCustomer={linked()}
          values={{ marketingConsent: true }}
        />
      );

      expect(await submit("site_tool")).toEqual({
        status: "error",
        message: "Started",
      });
      expect(startCheckout.mock.calls).toEqual([
        [
          {
            advertisedPriceToken: "signed-price",
            customer: "account",
            marketingConsent: true,
            marketingConsentSource: "site_tool",
            reservation: makeTestReservation({
              email: adaEmail,
              name: "Ada Lovelace",
              phone: "+420777777777",
            }),
          },
        ],
      ]);
    });

    test("sends a declined consent without a source", async () => {
      render(
        <Harness advertisedPrice={signedPrice} checkoutCustomer={linked()} />
      );

      await submit("site_tool");

      expect(startCheckout.mock.calls[0]?.[0]).toEqual({
        advertisedPriceToken: "signed-price",
        customer: "account",
        marketingConsent: false,
        reservation: makeTestReservation({
          email: adaEmail,
          name: "Ada Lovelace",
          phone: "+420777777777",
        }),
      });
    });

    test("books someone else without the account or consent", async () => {
      render(
        <Harness
          advertisedPrice={signedPrice}
          checkoutCustomer={linked({ initialMode: "contact" })}
          values={{
            ...existingCustomer.otherContact,
            emailConfirmation: graceEmail,
            marketingConsent: true,
          }}
        />
      );

      await submit("site_tool");

      expect(startCheckout.mock.calls[0]?.[0]).toEqual({
        advertisedPriceToken: "signed-price",
        reservation: makeTestReservation(existingCustomer.otherContact),
      });
    });
  });

  describe("site tool", () => {
    test("reports readiness from availability and the price", () => {
      const view = render(<Harness advertisedPrice={signedPrice} />);
      expect(siteTool?.readiness).toEqual({
        isPending: false,
        priceError: false,
        unavailableMessage: undefined,
      });
      expect(siteTool).toMatchObject({
        asksMarketingConsent: true,
        kind: "cowork",
        locale: "en-US",
      });

      for (const [props, isPending] of [
        [{ availability: { isPending: true } }, true],
        [{ advertisedPrice: { ...signedPrice, isFetching: true } }, true],
        [{ advertisedPrice: { isError: false, token: undefined } }, true],
        [{ advertisedPrice: { isError: true, token: undefined } }, false],
      ] as const) {
        view.rerender(<Harness advertisedPrice={signedPrice} {...props} />);
        expect(siteTool?.readiness.isPending).toBe(isPending);
      }
      expect(siteTool?.readiness.priceError).toBe(true);

      view.rerender(
        <Harness
          advertisedPrice={signedPrice}
          availability={{ isPending: false, unavailableMessage: "Taken" }}
        />
      );
      expect(siteTool?.readiness.unavailableMessage).toBe("Taken");
    });

    test("reads and gives marketing consent on the form", () => {
      const view = render(<Harness advertisedPrice={signedPrice} />);

      expect(siteTool?.hasMarketingConsent()).toBe(false);
      act(() => siteTool?.giveMarketingConsent());
      expect(siteTool?.hasMarketingConsent()).toBe(true);
      expect(
        getMarketingConsentCheckbox(view)?.getAttribute("data-state")
      ).toBe("checked");
    });

    test("applies a link's selection and says whether anything changed", () => {
      const fromSearchParams = mock(
        (
          searchParams: URLSearchParams,
          visit: (name: "date", value: string) => void
        ) => visit("date", searchParams.get("date") ?? "")
      );
      render(
        <Harness
          advertisedPrice={signedPrice}
          fromSearchParams={fromSearchParams}
        />
      );
      const dateField = () =>
        document.querySelector<HTMLInputElement>(
          'input[aria-label="Reservation date"]'
        );

      let changed: boolean | undefined;
      act(() => {
        changed = siteTool?.applySelection(
          new URLSearchParams({ date: "2026-10-20" })
        );
      });
      expect(changed).toBe(false);

      act(() => {
        changed = siteTool?.applySelection(
          new URLSearchParams({ date: "2026-10-25" })
        );
      });
      expect(changed).toBe(true);
      expect(dateField()?.value).toBe("2026-10-25");
    });
  });

  describe("submit button", () => {
    test("disables while checkout is busy or the selection unconfirmed", () => {
      const view = render(
        <Harness advertisedPrice={signedPrice} checkoutCustomer={linked()} />
      );
      expect(getSubmitButton(view).disabled).toBe(false);

      for (const state of [
        { checkout: { isSubmittingCheckout: true } },
        { checkout: { hasPreparedPayRedirect: true } },
        { emailVerification: { isVerifying: true } },
      ]) {
        checkoutState = state.checkout ?? {};
        emailVerificationState = state.emailVerification ?? {};
        view.rerender(
          <Harness advertisedPrice={signedPrice} checkoutCustomer={linked()} />
        );
        expect(getSubmitButton(view).disabled).toBe(true);
      }
      checkoutState = {};
      emailVerificationState = {};

      for (const props of [
        { advertisedPrice: { ...signedPrice, isFetching: true } },
        { advertisedPrice: { isError: true, token: "stale-price" } },
        { availability: { isPending: false, unavailableMessage: "Taken" } },
      ]) {
        view.rerender(
          <Harness
            advertisedPrice={signedPrice}
            checkoutCustomer={linked()}
            {...props}
          />
        );
        expect(getSubmitButton(view).disabled).toBe(true);
      }

      view.rerender(
        <Harness
          advertisedPrice={signedPrice}
          availability={{ isPending: true }}
          checkoutCustomer={linked()}
        />
      );
      expect(getSubmitButton(view).disabled).toBe(false);
      expect(getSubmitButton(view).dataset.reservationAvailabilityLoading).toBe(
        "true"
      );
      expect(
        view.queryByText(m.reservationAvailabilityLoading({}, en))
      ).toBeNull();
    });

    test("awaits a background availability check when continuing from the selection step", async () => {
      initialStep = "selection";
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          availability={{ isPending: true }}
        />
      );

      expect(getContinueButton(view).disabled).toBe(false);
      expect(
        view.queryByText(m.reservationAvailabilityLoading({}, en))
      ).toBeNull();

      await act(async () => {
        fireEvent.click(getContinueButton(view));
      });

      expect(querySubmitButton(view)).toBeNull();
      expect(getContinueButton(view).disabled).toBe(true);
      expect(getContinueButton(view).getAttribute("aria-busy")).toBe("true");

      await act(async () => {
        view.rerender(
          <Harness
            advertisedPrice={signedPrice}
            availability={{ isPending: false }}
          />
        );
      });

      await waitFor(() => expect(querySubmitButton(view)).not.toBeNull());
    });

    test("stays on the selection step when an awaited availability check reports unavailable", async () => {
      initialStep = "selection";
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          availability={{ isPending: true }}
        />
      );

      await act(async () => {
        fireEvent.click(getContinueButton(view));
      });

      await act(async () => {
        view.rerender(
          <Harness
            advertisedPrice={signedPrice}
            availability={{ isPending: false, unavailableMessage: "Taken" }}
          />
        );
      });

      await waitFor(() =>
        expect(capturePrePaymentOutcome.mock.calls).toEqual([
          ["availability_changed"],
        ])
      );
      expect(querySubmitButton(view)).toBeNull();
      expect(view.getByText("Taken")).toBeDefined();
      expect(setSubmissionError).not.toHaveBeenCalled();

      // Changing to an available selection clears the error without needing a
      // retry submit to wipe a stale submission error.
      await act(async () => {
        view.rerender(
          <Harness
            advertisedPrice={signedPrice}
            availability={{ isPending: false }}
          />
        );
      });
      expect(view.queryByText("Taken")).toBeNull();
      expect(getContinueButton(view).disabled).toBe(false);
    });

    test("awaits a background availability check on submit and starts checkout once settled", async () => {
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          availability={{ isPending: true }}
          checkoutCustomer={linked()}
        />
      );

      await act(async () => {
        fireEvent.click(getSubmitButton(view));
      });

      expect(startCheckout).not.toHaveBeenCalled();
      expect(getSubmitButton(view).disabled).toBe(true);
      expect(getSubmitButton(view).getAttribute("aria-busy")).toBe("true");

      // Also wait if availability settlement triggers a price refresh before
      // starting checkout with the fresh token.
      await act(async () => {
        view.rerender(
          <Harness
            advertisedPrice={{ ...signedPrice, isFetching: true }}
            availability={{ isPending: false }}
            checkoutCustomer={linked()}
          />
        );
      });
      expect(startCheckout).not.toHaveBeenCalled();

      await act(async () => {
        view.rerender(
          <Harness
            advertisedPrice={{ isError: false, token: "refreshed-price" }}
            availability={{ isPending: false }}
            checkoutCustomer={linked()}
          />
        );
      });

      await waitFor(() => expect(startCheckout).toHaveBeenCalledTimes(1));
      expect(startCheckout.mock.calls[0]?.[0]).toMatchObject({
        advertisedPriceToken: "refreshed-price",
      });
    });

    test("rejects submission after awaiting an availability check that turns out unavailable", async () => {
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          availability={{ isPending: true }}
          checkoutCustomer={linked()}
        />
      );

      await act(async () => {
        fireEvent.click(getSubmitButton(view));
      });
      expect(startCheckout).not.toHaveBeenCalled();

      await act(async () => {
        view.rerender(
          <Harness
            advertisedPrice={signedPrice}
            availability={{ isPending: false, unavailableMessage: "Taken" }}
            checkoutCustomer={linked()}
          />
        );
      });

      await waitFor(() =>
        expect(setSubmissionError.mock.calls).toEqual([["Taken"]])
      );
      expect(capturePrePaymentOutcome.mock.calls).toEqual([
        ["availability_changed"],
      ]);
      expect(startCheckout).not.toHaveBeenCalled();
    });

    test("rejects invalid fields immediately instead of waiting on background availability", async () => {
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          availability={{ isPending: true }}
          requiresName
        />
      );

      await act(async () => {
        fireEvent.click(getSubmitButton(view));
      });

      expect(capturePrePaymentOutcome.mock.calls).toEqual([["validation"]]);
      expect(getSubmitButton(view).getAttribute("aria-busy")).toBeNull();
      expect(verifyEmail).not.toHaveBeenCalled();
    });

    test("ignores a synchronous duplicate submit while awaiting availability", async () => {
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          availability={{ isPending: true }}
          checkoutCustomer={linked()}
        />
      );
      const formElement = elementOf(
        view.container.querySelector("form"),
        HTMLFormElement
      );

      await act(async () => {
        fireEvent.submit(formElement);
        fireEvent.submit(formElement);
      });

      await act(async () => {
        view.rerender(
          <Harness
            advertisedPrice={signedPrice}
            availability={{ isPending: false }}
            checkoutCustomer={linked()}
          />
        );
      });

      await waitFor(() => expect(startCheckout).toHaveBeenCalledTimes(1));
    });

    test("cancels a pending availability wait cleanly on unmount", async () => {
      const view = render(
        <Harness
          advertisedPrice={signedPrice}
          availability={{ isPending: true }}
          checkoutCustomer={linked()}
        />
      );

      await act(async () => {
        fireEvent.click(getSubmitButton(view));
      });
      await act(async () => {
        view.unmount();
      });

      expect(startCheckout).not.toHaveBeenCalled();
    });

    test("shows a checkout or email verification error", () => {
      checkoutState = { submissionError: "Checkout failed" };
      emailVerificationState = { error: "Email failed" };
      const view = render(<Harness advertisedPrice={signedPrice} />);
      expect(view.getByRole("alert").textContent).toBe("Checkout failed");

      checkoutState = {};
      view.rerender(<Harness advertisedPrice={signedPrice} />);
      expect(view.getByRole("alert").textContent).toBe("Email failed");
    });

    test("marks the price as loading only before a first price", () => {
      const view = render(
        <Harness advertisedPrice={{ ...signedPrice, isFetching: true }} />
      );
      expect(getSubmitButton(view).dataset.reservationPriceLoading).toBe(
        "false"
      );

      view.rerender(
        <Harness
          advertisedPrice={{
            isError: false,
            isFetching: true,
            token: undefined,
          }}
        />
      );
      expect(getSubmitButton(view).dataset.reservationPriceLoading).toBe(
        "true"
      );
    });
  });

  describe("for a booking the customer already has", () => {
    const orderId = workspaceReservationIdSchema.make(
      "01a2d599-7790-7bd2-8eb2-f621aaff7ed6"
    );
    const bookingUrl = `/en-US/reservation/status/${orderId}`;
    const renderRepeated = (
      booking: Pick<ReservationExistingBooking, "payment" | "noOtherPlace">
    ) => {
      checkoutState = { repeatedBooking: { ...booking, orderId, bookingUrl } };
      const view = render(
        <Harness advertisedPrice={signedPrice} checkoutCustomer={linked()} />
      );
      return {
        view,
        notice: elementOf(
          view.container.querySelector("[data-existing-booking]"),
          HTMLElement
        ),
        another: view.container.querySelector(
          "#reservation-repeated-booking-another"
        ),
      };
    };

    test.each(["pending", "paid"] as const)(
      "offers the %s booking first, and another one only as a choice",
      async (payment) => {
        const { another, notice, view } = renderRepeated({ payment });

        expect(document.activeElement).toBe(notice);
        expect(querySubmitButton(view)).toBeNull();
        expect(notice.querySelector(`a[href="${bookingUrl}"]`)).not.toBeNull();
        expect(startCheckout).not.toHaveBeenCalled();

        await act(async () => {
          fireEvent.click(elementOf(another, HTMLButtonElement));
        });

        expect(startCheckout).toHaveBeenCalledTimes(1);
        expect(startCheckout.mock.calls[0]?.[0]).toMatchObject({
          besidesOrderId: orderId,
        });
      }
    );

    test("only opens the booking when no other place is free", () => {
      const { another, notice } = renderRepeated({
        payment: "pending",
        noOtherPlace: true,
      });

      expect(another).toBeNull();
      expect(notice.querySelector(`a[href="${bookingUrl}"]`)).not.toBeNull();
    });
  });

  test("shows the Pay page's skeleton while checkout is prepared", () => {
    checkoutState = { isPreparingCheckout: true };
    const view = render(<Harness advertisedPrice={signedPrice} />);

    expect(view.container.querySelector("form")).toBeNull();
    expect(view.container.innerHTML).not.toBe("");
  });
});
