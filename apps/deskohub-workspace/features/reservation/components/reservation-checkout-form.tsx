"use client";

import type { ReservationCheckoutCustomerForm } from "@deskohub/workspace-domain/features/reservation/reservation-existing-customer";
import type {
  ReservationOrderData,
  ReservationOrderIssuanceData,
} from "@deskohub/workspace-domain/features/reservation/reservation-order";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { FieldPath, FieldValues, UseFormReturn } from "react-hook-form";
import { usePrepareReservationSiteTool } from "@/features/agent-tools/webmcp/use-prepare-reservation-site-tool";
import type { CheckoutSessionId } from "@/features/checkout/checkout-identifiers";
import type { CheckoutStatusSummaryPresentation } from "@/features/checkout/checkout-status-summary-presentation";
import type { CheckoutSummaryDiscount } from "@/features/checkout/checkout-summary";
import { CheckoutPayPageSkeleton } from "@/features/checkout/components/checkout-pay-page-skeleton";
import { type Locale, m } from "@/features/i18n";
import type { ReservationCheckoutStep } from "@/features/reservation/reservation-checkout-step";
import { Form } from "@/shared/components/ui/form";
import type { Money } from "@/shared/money/money";
import { ReservationBillingFields } from "./reservation-billing-fields";
import {
  continueReservationToContact,
  isReservationSubmitDisabled,
  type ReservationCheckoutFormFields,
  type ReservationFormData,
  type ReservationFormFieldVisitor,
  type ReservationFormSubmission,
  type ReservationFormSubmissionContext,
  type ReservationSpace,
  type ReservationSubmitOptions,
  submitReservationForm,
} from "./reservation-checkout-form-submission";
import {
  ReservationContactHint,
  type ReservationCustomer,
  ReservationCustomerSection,
  useReservationCustomer,
} from "./reservation-customer-fields";
import { ReservationFormCard } from "./reservation-form-card";
import { ReservationFormSale } from "./reservation-form-sale";
import { ReservationMarketingConsentField } from "./reservation-marketing-consent-field";
import {
  type RequestedReservationTime,
  ReservationOwnBooking,
} from "./reservation-own-booking";
import { ReservationPrivacyNotice } from "./reservation-privacy-notice";
import { ReservationRepeatedBooking } from "./reservation-repeated-booking";
import { ReservationSelectionSummary } from "./reservation-selection-summary";
import { ReservationSubmitSection } from "./reservation-submit-section";
import { useCheckoutEmailVerification } from "./use-checkout-email-verification";
import {
  type ReservationExistingBooking,
  type UseReservationCheckoutOptions,
  useReservationCheckout,
} from "./use-reservation-checkout";
import { useReservationCheckoutStep } from "./use-reservation-checkout-step";

export type {
  ReservationFormSubmission,
  ReservationSpace,
} from "./reservation-checkout-form-submission";

/** The selected option's advertised price, as checkout submits and shows it. */
export type ReservationCheckoutAdvertisedPrice = {
  readonly isError: boolean;
  readonly isFetching: boolean;
  readonly retry: () => void;
  readonly token?: string;
  readonly sale?: {
    readonly discounts: readonly CheckoutSummaryDiscount[];
    readonly productLabel: string;
  };
  /** The selection's advertised total, with the price before discounts. */
  readonly total?: {
    readonly amount: Money;
    readonly originalAmount?: Money;
  };
};

type ReservationCheckoutFormProps<
  Input extends FieldValues,
  Data extends ReservationFormData,
> = {
  readonly advertisedPrice: ReservationCheckoutAdvertisedPrice;
  readonly availability: {
    /**
     * Whether availability for the current selection has not settled yet. A
     * background refetch of settled availability is not pending: submission
     * re-checks availability authoritatively.
     */
    readonly isPending: boolean;
    readonly unavailableMessage?: string;
    /** The selected time, to find out whether the customer's own booking has it. */
    readonly requested?: RequestedReservationTime;
  };
  readonly checkoutCustomer: ReservationCheckoutCustomerForm;
  readonly checkoutSessionId?: CheckoutSessionId;
  readonly children: ReactNode;
  readonly fields: ReservationCheckoutFormFields<Input>;
  readonly form: UseFormReturn<Input, unknown, Data>;
  readonly getReservation: (data: Data) => ReservationOrderIssuanceData;
  readonly locale: Locale;
  readonly confirmSelection?: () => Promise<boolean>;
  readonly onHoldPrepared: UseReservationCheckoutOptions["onHoldPrepared"];
  /** The space picked at the first step, summarized at the contact step. */
  readonly selectionSummary: CheckoutStatusSummaryPresentation;
  /** The family the form books, and its selection values from link parameters. */
  readonly selection: {
    readonly kind: ReservationOrderData["kind"];
    /** Some linked choices depend on information that the link cannot supply. */
    readonly canApply?: (searchParams: URLSearchParams) => boolean;
    /** Runs when the site tool puts a link's selection on the form. */
    readonly onApply?: (searchParams: URLSearchParams) => void;
    /** Visits each selection field a link's parameters set, in link order. */
    readonly fromSearchParams: (
      searchParams: URLSearchParams,
      visit: ReservationFormFieldVisitor<Input>
    ) => void;
  };
  /** Absent for a space that books at its advertised price with no extras. */
  readonly space?: ReservationSpace<Data>;
};

/**
 * Who the form books for: the account, or someone else's contact, and
 * whether it asks for the account's marketing consent.
 */
function useReservationFormCustomer(
  checkoutCustomer: ReservationCheckoutCustomerForm
) {
  const existingCustomer =
    checkoutCustomer.status === "linked" ||
    checkoutCustomer.status === "review-account"
      ? checkoutCustomer.existingCustomer
      : undefined;
  const customer = useReservationCustomer(existingCustomer);
  return {
    // Consent belongs to the account's own Dotypos customer, so the account
    // card asks only until it is given, and someone else's contact never.
    asksMarketingConsent: existingCustomer
      ? customer.mode === "account" && !existingCustomer.hasMarketingConsent
      : true,
    booksForSomeoneElse: Boolean(
      existingCustomer && customer.mode === "contact"
    ),
    customer,
  };
}

/** Lets the site tool fill and submit the form as the customer would. */
function useReservationFormSiteTool<Input extends FieldValues>({
  advertisedPrice,
  asksMarketingConsent,
  availability,
  fields,
  form,
  locale,
  selection,
  space,
  submit,
}: {
  readonly advertisedPrice: {
    readonly isError: boolean;
    readonly isFetching: boolean;
    readonly token?: string;
  };
  readonly asksMarketingConsent: boolean;
  readonly availability: {
    readonly isPending: boolean;
    readonly unavailableMessage?: string;
  };
  readonly fields: ReservationCheckoutFormFields<Input>;
  readonly form: Pick<UseFormReturn<Input>, "getValues" | "setValue">;
  readonly locale: Locale;
  readonly selection: ReservationCheckoutFormProps<
    Input,
    ReservationFormData
  >["selection"];
  readonly space?: Pick<ReservationSpace<never>, "siteTool">;
  readonly submit: (
    options: ReservationSubmitOptions
  ) => Promise<ReservationFormSubmission>;
}) {
  const { marketingConsent } = fields;
  usePrepareReservationSiteTool({
    ...space?.siteTool,
    asksMarketingConsent,
    hasMarketingConsent: () =>
      Object.is(form.getValues(marketingConsent.name), marketingConsent.value),
    giveMarketingConsent: () =>
      form.setValue(marketingConsent.name, marketingConsent.value, {
        shouldDirty: true,
        shouldTouch: true,
      }),
    applySelection: (searchParams) => {
      if (selection.canApply?.(searchParams) === false) return false;
      selection.onApply?.(searchParams);
      let changed = false;
      selection.fromSearchParams(searchParams, (name, value) => {
        if (Object.is(form.getValues(name), value)) return;
        form.setValue(name, value, {
          shouldDirty: true,
          shouldValidate: true,
        });
        changed = true;
      });
      return changed;
    },
    captureSelection: (searchParams) => {
      const captured: {
        readonly field: FieldPath<Input>;
        readonly value: unknown;
      }[] = [];
      selection.fromSearchParams(searchParams, (field) => {
        captured.push({ field, value: form.getValues(field) });
      });
      return () =>
        selection.canApply?.(searchParams) !== false &&
        captured.every(({ field, value }) =>
          Object.is(form.getValues(field), value)
        );
    },
    kind: selection.kind,
    locale,
    readiness: {
      isPending:
        availability.isPending ||
        advertisedPrice.isFetching ||
        (!advertisedPrice.token && !advertisedPrice.isError),
      priceError: advertisedPrice.isError,
      unavailableMessage: availability.unavailableMessage,
    },
    submit: (marketingConsentSource, siteTool) =>
      submit({
        marketingConsentSource,
        siteTool,
      }),
  });
}

/**
 * Details typed before the email verification that signed this account in
 * continue to payment on their own once the page can submit them. A failed
 * attempt leaves the filled form for the customer to retry.
 */
function useContinuedCheckout({
  checkoutCustomer,
  isContactStep,
  isSubmitDisabled,
}: {
  readonly checkoutCustomer: ReservationCheckoutCustomerForm;
  readonly isContactStep: boolean;
  readonly isSubmitDisabled: boolean;
}) {
  const formRef = useRef<HTMLFormElement>(null);
  const hasContinuedCheckout = useRef(false);
  const continuesCheckout =
    checkoutCustomer.status === "profile-missing" &&
    checkoutCustomer.continuesCheckout &&
    isContactStep;
  useEffect(() => {
    if (!continuesCheckout || isSubmitDisabled || hasContinuedCheckout.current)
      return;
    hasContinuedCheckout.current = true;
    formRef.current?.requestSubmit();
  }, [continuesCheckout, isSubmitDisabled]);
  return formRef;
}

/**
 * Moves focus to the step's heading when the step changes in place. Both
 * steps share one button, which would otherwise keep the focus below the
 * new step.
 */
function useStepHeadingFocus(step: ReservationCheckoutStep) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const shownStep = useRef(step);
  useEffect(() => {
    if (shownStep.current === step) return;
    shownStep.current = step;
    headingRef.current?.focus({ preventScroll: true });
  }, [step]);
  return headingRef;
}

const getSaleBanner = (
  sale: ReservationCheckoutFormProps<
    FieldValues,
    ReservationFormData
  >["advertisedPrice"]["sale"],
  locale: Locale
) =>
  sale?.discounts.length ? (
    <ReservationFormSale
      discounts={sale.discounts}
      locale={locale}
      productLabel={sale.productLabel}
    />
  ) : undefined;

/** The contact-details step, after the space picked at the first step. */
function ReservationContactStep({
  asksMarketingConsent,
  checkoutCustomer,
  customer,
  holderOnly,
  isContactStep,
  locale,
  onChangeSelection,
  selectionSummary,
  total,
}: {
  readonly asksMarketingConsent: boolean;
  readonly checkoutCustomer: ReservationCheckoutCustomerForm;
  readonly customer: ReservationCustomer;
  readonly holderOnly: boolean;
  readonly isContactStep: boolean;
  readonly locale: Locale;
  readonly onChangeSelection: () => void;
  readonly selectionSummary: CheckoutStatusSummaryPresentation;
  readonly total: ReservationCheckoutFormProps<
    FieldValues,
    ReservationFormData
  >["advertisedPrice"]["total"];
}) {
  return (
    <div className="space-y-7" hidden={!isContactStep}>
      {isContactStep && (
        <ReservationSelectionSummary
          locale={locale}
          onChange={onChangeSelection}
          summary={selectionSummary}
          total={total}
        />
      )}
      <ReservationCustomerSection
        checkoutCustomer={checkoutCustomer}
        customer={customer}
        holderOnly={holderOnly}
        locale={locale}
      />
      {checkoutCustomer.status !== "support-required" && (
        <>
          <ReservationBillingFields locale={locale} />
          <ReservationPrivacyNotice locale={locale} />
          {asksMarketingConsent && (
            <ReservationMarketingConsentField locale={locale} />
          )}
        </>
      )}
      {checkoutCustomer.status === "signed-out" && (
        <ReservationContactHint>
          {m.reservationContactVerificationHint({}, { locale })}
        </ReservationContactHint>
      )}
    </div>
  );
}

/**
 * Keeps the latest committed submission context and lets a submit wait for a
 * background availability check (and any advertised price refresh it triggers)
 * to finish.
 */
function useAvailabilitySubmissionWait<
  Input extends FieldValues,
  Data extends ReservationFormData,
>(
  baseSubmission: Omit<
    ReservationFormSubmissionContext<Input, Data>,
    "awaitAvailability"
  >
) {
  type Context = ReservationFormSubmissionContext<Input, Data>;
  const waitersRef = useRef<Array<(settled: Context | undefined) => void>>([]);
  const [isAwaitingAvailability, setIsAwaitingAvailability] = useState(false);

  const latestRef = useRef<Context | undefined>(undefined);
  const awaitAvailability = () => {
    const latest = latestRef.current;
    if (
      latest &&
      !latest.availability.isPending &&
      !latest.advertisedPrice.isFetching
    ) {
      return Promise.resolve(latest);
    }
    setIsAwaitingAvailability(true);
    return new Promise<Context | undefined>((resolve) => {
      waitersRef.current.push(resolve);
    });
  };
  const submission: Context = {
    ...baseSubmission,
    awaitAvailability,
  };

  const isAvailabilityPending = submission.availability.isPending;
  const isPriceFetching = submission.advertisedPrice.isFetching;

  useEffect(() => {
    latestRef.current = submission;
  });

  useEffect(() => {
    if (
      !isAwaitingAvailability ||
      isAvailabilityPending ||
      isPriceFetching ||
      waitersRef.current.length === 0
    ) {
      return;
    }
    const latest = latestRef.current;
    if (!latest) return;
    const pendingWaiters = waitersRef.current;
    waitersRef.current = [];
    setIsAwaitingAvailability(false);
    for (const resolve of pendingWaiters) resolve(latest);
  }, [isAvailabilityPending, isAwaitingAvailability, isPriceFetching]);

  useEffect(
    () => () => {
      const pendingWaiters = waitersRef.current;
      waitersRef.current = [];
      for (const resolve of pendingWaiters) resolve(undefined);
    },
    []
  );

  return { isAwaitingAvailability, submission };
}

/**
 * The submit section, hidden on the contact step when support must sort out
 * the account before it can book.
 */
function ReservationCheckoutFooter({
  advertisedPrice,
  availability,
  checkoutCustomer,
  disabled,
  isAwaitingAvailability,
  isContactStep,
  locale,
  onBookAnother,
  repeatedBooking,
  submissionError,
}: {
  readonly advertisedPrice: ReservationCheckoutAdvertisedPrice;
  readonly availability: ReservationCheckoutFormProps<
    FieldValues,
    ReservationFormData
  >["availability"];
  readonly checkoutCustomer: ReservationCheckoutCustomerForm;
  readonly disabled: boolean;
  readonly isAwaitingAvailability: boolean;
  readonly isContactStep: boolean;
  readonly locale: Locale;
  readonly onBookAnother: (
    besidesOrderId: ReservationExistingBooking["orderId"]
  ) => void;
  readonly repeatedBooking?: ReservationExistingBooking;
  readonly submissionError?: string;
}) {
  // The form comes back from its loading state at the top of the page, with
  // the answer to its submission further down.
  const noticeTakesFocusRef = useRef(true);
  if (isContactStep && checkoutCustomer.status === "support-required") {
    return null;
  }

  if (isContactStep && repeatedBooking) {
    return (
      <ReservationRepeatedBooking
        booking={repeatedBooking}
        disabled={disabled || isAwaitingAvailability}
        locale={locale}
        onBookAnother={onBookAnother}
        takesFocusRef={noticeTakesFocusRef}
      />
    );
  }

  const { requested, unavailableMessage } = availability;
  return (
    <>
      <ReservationSubmitSection
        continues={!isContactStep}
        disabled={disabled}
        isAvailabilityLoading={availability.isPending}
        isPriceLoading={advertisedPrice.isFetching && !advertisedPrice.token}
        locale={locale}
        onRetryPrice={advertisedPrice.retry}
        pending={isAwaitingAvailability}
        priceError={advertisedPrice.isError}
        retryingPrice={advertisedPrice.isFetching}
        submissionError={submissionError}
        unavailableMessage={unavailableMessage}
      />
      {unavailableMessage &&
        requested &&
        checkoutCustomer.status === "linked" && (
          <ReservationOwnBooking locale={locale} requested={requested} />
        )}
    </>
  );
}

export function ReservationCheckoutForm<
  Input extends FieldValues,
  Data extends ReservationFormData,
>({
  advertisedPrice,
  availability,
  checkoutCustomer,
  checkoutSessionId,
  children,
  fields,
  form,
  getReservation,
  locale,
  confirmSelection,
  onHoldPrepared,
  selectionSummary,
  selection,
  space,
}: ReservationCheckoutFormProps<Input, Data>) {
  const checkoutStep = useReservationCheckoutStep();
  const stepHeadingRef = useStepHeadingFocus(checkoutStep.step);
  const { asksMarketingConsent, booksForSomeoneElse, customer } =
    useReservationFormCustomer(checkoutCustomer);
  const emailVerification = useCheckoutEmailVerification({ locale });
  const onOfferRefused = space?.onOfferRefused;
  const checkout = useReservationCheckout({
    initialCheckoutSessionId: checkoutSessionId,
    locale,
    onHoldPrepared,
    onOfferRefused:
      onOfferRefused &&
      ((outcome) => {
        checkoutStep.goTo("selection");
        onOfferRefused(outcome);
      }),
  });
  const isSubmissionActiveRef = useRef(false);
  const { isAwaitingAvailability, submission } = useAvailabilitySubmissionWait({
    advertisedPrice,
    asksMarketingConsent,
    availability,
    booksForSomeoneElse,
    checkout,
    checkoutCustomer,
    checkoutStep,
    emailVerification,
    fields,
    form,
    getReservation,
    locale,
    space,
  });
  const submit = (options?: ReservationSubmitOptions) =>
    submitReservationForm(submission, options);
  useReservationFormSiteTool({
    advertisedPrice,
    asksMarketingConsent,
    availability,
    fields,
    form,
    locale,
    selection,
    space,
    submit,
  });

  /** One submission at a time, whichever button started it. */
  const runSubmission = (run: () => Promise<unknown>) => {
    if (isSubmissionActiveRef.current) return;
    isSubmissionActiveRef.current = true;
    void run().finally(() => {
      isSubmissionActiveRef.current = false;
    });
  };

  const isContactStep = checkoutStep.step === "contact";
  const displayedPrice = space?.price ?? advertisedPrice;
  const isSubmitDisabled = isReservationSubmitDisabled(
    submission,
    isContactStep
  );
  const formRef = useContinuedCheckout({
    checkoutCustomer,
    isContactStep,
    isSubmitDisabled,
  });

  if (checkout.isPreparingCheckout) {
    return <CheckoutPayPageSkeleton locale={locale} />;
  }

  return (
    <ReservationFormCard sale={getSaleBanner(displayedPrice.sale, locale)}>
      <Form {...form}>
        <form
          className="relative space-y-7"
          noValidate
          onSubmit={(event) => {
            // The selection step's button submits too, so the date and time
            // fields can stop an entry they can't take before the step moves
            // on.
            event.preventDefault();
            runSubmission(async () => {
              if (isContactStep) {
                await submit({ event });
                return;
              }
              if (confirmSelection) {
                const valid = await form.trigger(fields.selection);
                if (!valid) return;
                const confirmed = await confirmSelection();
                if (!confirmed) return;
              }
              await continueReservationToContact(submission);
            });
          }}
          ref={formRef}
        >
          {/* The steps above name the step; keyboard focus shows it here too,
              in the card's top padding. */}
          <h2
            className="sr-only text-xs font-semibold uppercase tracking-[0.14em] text-navy-blue/72 focus-visible:not-sr-only focus-visible:absolute focus-visible:-top-5 focus-visible:-left-2 focus-visible:rounded focus-visible:px-2"
            ref={stepHeadingRef}
            tabIndex={-1}
          >
            {isContactStep
              ? m.checkoutOrderStepContact({}, { locale })
              : m.checkoutOrderStepChooseSpace({}, { locale })}
          </h2>
          {/* Both steps stay mounted, so going back keeps what was typed. The
              hidden selection is disabled, so its fields don't hold up the
              contact step's submission; the form's values still decide it. */}
          <fieldset
            className="min-w-0 space-y-7"
            disabled={isContactStep}
            hidden={isContactStep}
          >
            {children}
          </fieldset>
          <ReservationContactStep
            asksMarketingConsent={asksMarketingConsent}
            checkoutCustomer={checkoutCustomer}
            customer={customer}
            holderOnly={space?.holderOnly ?? false}
            isContactStep={isContactStep}
            locale={locale}
            onChangeSelection={() => {
              checkout.clearRepeatedBooking();
              checkoutStep.goTo("selection");
            }}
            selectionSummary={selectionSummary}
            total={displayedPrice.total}
          />
          <ReservationCheckoutFooter
            advertisedPrice={advertisedPrice}
            availability={availability}
            checkoutCustomer={checkoutCustomer}
            disabled={isSubmitDisabled}
            isAwaitingAvailability={isAwaitingAvailability}
            isContactStep={isContactStep}
            locale={locale}
            onBookAnother={(besidesOrderId) =>
              runSubmission(() => submit({ besidesOrderId }))
            }
            repeatedBooking={checkout.repeatedBooking}
            submissionError={
              checkout.submissionError ?? emailVerification.error
            }
          />
        </form>
      </Form>
    </ReservationFormCard>
  );
}
