import type { ReservationBillingSelectionInput } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import type { ExistingBooking } from "@deskohub/workspace-domain/features/checkout/existing-booking";
import type {
  ReservationCheckoutCustomerForm,
  ReservationContactValues,
} from "@deskohub/workspace-domain/features/reservation/reservation-existing-customer";
import type { ReservationOrderIssuanceData } from "@deskohub/workspace-domain/features/reservation/reservation-order";
import type { FormEvent } from "react";
import type {
  FieldErrors,
  FieldPath,
  FieldPathValue,
  FieldValues,
  UseFormReturn,
} from "react-hook-form";
import type {
  SiteToolEntryPackQuote,
  SiteToolReservationForm,
  SiteToolReservationIntent,
} from "@/features/agent-tools/webmcp/use-prepare-reservation-site-tool";
import { type Locale, m } from "@/features/i18n";
import {
  getInvalidFormFields,
  type InvalidFormField,
} from "@/shared/utils/form-field-errors";
import type { ReservationCheckoutAdvertisedPrice } from "./reservation-checkout-form";
import { confirmReservationContactEmail } from "./reservation-customer-fields";
import type {
  CheckoutContactExtras,
  useCheckoutEmailVerification,
} from "./use-checkout-email-verification";
import type {
  CheckoutExtras,
  CheckoutSubmission,
  UseReservationCheckoutOptions,
  useReservationCheckout,
} from "./use-reservation-checkout";
import type { useReservationCheckoutStep } from "./use-reservation-checkout-step";

export type ReservationFormData = FieldValues &
  ReservationContactValues & {
    readonly billing: ReservationBillingSelectionInput;
    readonly marketingConsent: boolean;
  };

/** Where a submission of the form led. */
export type ReservationFormSubmission =
  | CheckoutSubmission
  | {
      readonly status: "invalid";
      readonly fields: readonly InvalidFormField[];
    }
  /**
   * A signed-out customer was sent the sign-in email; checkout continues
   * once they verify it.
   */
  | { readonly status: "email-verification" };

export type ReservationSubmitOptions = {
  readonly event?: FormEvent<HTMLFormElement>;
  /** Labels a marketing consent the site tool ticked for the customer. */
  readonly marketingConsentSource?: "site_tool";
  readonly siteTool?: SiteToolReservationIntent;
  /** The customer's own booking they chose to book another one beside. */
  readonly besidesOrderId?: ExistingBooking["orderId"];
};

/** What a submission asks for beside the form's own values. */
type ReservationSubmitIntent = Omit<ReservationSubmitOptions, "event">;

type ReservationCheckout = ReturnType<typeof useReservationCheckout>;

type AdvertisedPriceState = Pick<
  ReservationCheckoutAdvertisedPrice,
  "isError" | "isFetching" | "token"
>;

type AvailabilityState = {
  readonly isPending: boolean;
  readonly unavailableMessage?: string;
};

/** Visits one form field with a value of that field's type. */
export type ReservationFormFieldVisitor<Input extends FieldValues> = <
  Name extends FieldPath<Input>,
>(
  name: Name,
  value: FieldPathValue<Input, Name>
) => void;

/** One form field with a value of that field's own type. */
type ReservationFormFieldEntry<Input extends FieldValues> = {
  readonly [Name in FieldPath<Input>]: {
    readonly name: Name;
    readonly value: FieldPathValue<Input, Name>;
  };
}[FieldPath<Input>];

/** The fields of a reservation form the checkout reads and writes by name. */
export type ReservationCheckoutFormFields<Input extends FieldValues> = {
  /**
   * The fields of the selection step, checked before the contact step. The
   * contact-details fields are never among them.
   */
  readonly selection: readonly FieldPath<Input>[];
  /** The repeated email of someone else's contact. */
  readonly emailConfirmation: FieldPath<Input>;
  /** The marketing-consent field with the value that gives consent. */
  readonly marketingConsent: ReservationFormFieldEntry<Input>;
};

/**
 * How booking one space differs from booking at its advertised price: what the
 * customer sees and what goes with the reservation. The checkout form carries
 * these through without knowing which space they belong to.
 */
export type ReservationSpace<Data> = {
  /** The price this booking shows while it isn't the advertised one. */
  readonly price?: Pick<ReservationCheckoutAdvertisedPrice, "sale" | "total">;
  /** Whether only the account holder can be the booking's contact. */
  readonly holderOnly?: boolean;
  /** What checkout receives beside the reservation. */
  readonly checkoutExtras?: (data: Data) => CheckoutExtras;
  /** What must survive a signed-out customer's email check, beside the contact. */
  readonly contactExtras?: (data: Data) => CheckoutContactExtras;
  /** Runs, back at the selection step, when checkout refuses the offer. */
  readonly onOfferRefused?: UseReservationCheckoutOptions["onOfferRefused"];
  /** What the site tool reads and drives in this space only. */
  readonly siteTool?: Pick<
    SiteToolReservationForm,
    "applyEntryPack" | "entryPackId" | "officeSelection"
  >;
};

/** What the checkout form's submission reads and drives in one render. */
export type ReservationFormSubmissionContext<
  Input extends FieldValues,
  Data extends ReservationFormData,
> = {
  readonly advertisedPrice: AdvertisedPriceState;
  readonly asksMarketingConsent: boolean;
  readonly availability: AvailabilityState;
  /**
   * Waits for an in-flight background availability check (and any advertised
   * price refresh it triggers) to finish, resolving with the latest render's
   * context or `undefined` if the form unmounts.
   */
  readonly awaitAvailability: () => Promise<
    ReservationFormSubmissionContext<Input, Data> | undefined
  >;
  readonly booksForSomeoneElse: boolean;
  readonly checkout: ReservationCheckout;
  readonly checkoutCustomer: ReservationCheckoutCustomerForm;
  readonly checkoutStep: ReturnType<typeof useReservationCheckoutStep>;
  readonly emailVerification: ReturnType<typeof useCheckoutEmailVerification>;
  readonly fields: ReservationCheckoutFormFields<Input>;
  readonly form: UseFormReturn<Input, unknown, Data>;
  readonly getReservation: (data: Data) => ReservationOrderIssuanceData;
  readonly locale: Locale;
  readonly space?: ReservationSpace<Data>;
};

/**
 * The fields of the contact-details step. Every other field belongs to the
 * space picked at the first step.
 */
const contactStepFieldNames: ReadonlySet<string> = new Set([
  "address",
  "billing",
  "email",
  "emailConfirmation",
  "marketingConsent",
  "name",
  "phone",
]);

/** Whether the repeated email for someone else's contact fails to match. */
const rejectEmailConfirmationMismatch = <
  Input extends FieldValues,
  Data extends ReservationFormData,
>({
  booksForSomeoneElse,
  checkout,
  fields,
  form,
  locale,
}: ReservationFormSubmissionContext<Input, Data>):
  | ReservationFormSubmission
  | undefined => {
  if (
    booksForSomeoneElse &&
    !confirmReservationContactEmail(form, fields.emailConfirmation, locale)
  ) {
    checkout.capturePrePaymentOutcome("validation");
    return {
      status: "invalid",
      fields: [
        {
          name: "emailConfirmation",
          message: m.contactValidationEmailConfirmationMismatch({}, { locale }),
        },
      ],
    };
  }
  return undefined;
};

/** Reports an availability check that ruled the selection out. */
const rejectUnavailableSelection = <
  Input extends FieldValues,
  Data extends ReservationFormData,
>({
  availability,
  checkout,
}: ReservationFormSubmissionContext<Input, Data>):
  | ReservationFormSubmission
  | undefined => {
  if (!availability.unavailableMessage) return undefined;
  checkout.capturePrePaymentOutcome("availability_changed");
  checkout.setSubmissionError(availability.unavailableMessage);
  return { status: "error", message: availability.unavailableMessage };
};

/** Marketing consent fields to send; omitted when the account already consented. */
const getMarketingConsentPayload = (
  asksMarketingConsent: boolean,
  marketingConsent: boolean,
  marketingConsentSource: "site_tool" | undefined
) =>
  asksMarketingConsent
    ? {
        marketingConsent,
        ...(marketingConsent &&
          marketingConsentSource && { marketingConsentSource }),
      }
    : undefined;

/** The checkout request for valid details under a signed price. */
const getCheckoutDetails = <
  Input extends FieldValues,
  Data extends ReservationFormData,
>(
  {
    asksMarketingConsent,
    booksForSomeoneElse,
    getReservation,
    space,
  }: ReservationFormSubmissionContext<Input, Data>,
  {
    advertisedPriceToken,
    data,
    marketingConsentSource,
    entryPackQuote,
  }: {
    readonly advertisedPriceToken: string;
    readonly data: Data;
    readonly marketingConsentSource: "site_tool" | undefined;
    readonly entryPackQuote: SiteToolEntryPackQuote | undefined;
  }
): Parameters<ReservationCheckout["startCheckout"]>[0] => ({
  advertisedPriceToken: entryPackQuote?.token ?? advertisedPriceToken,
  ...(entryPackQuote && { siteToolEntryPackQuote: true }),
  ...(!booksForSomeoneElse && { customer: "account" }),
  ...getMarketingConsentPayload(
    asksMarketingConsent,
    data.marketingConsent,
    marketingConsentSource
  ),
  reservation: getReservation(data),
  ...space?.checkoutExtras?.(data),
});

const isEntryPackQuoteUnavailable = <
  Input extends FieldValues,
  Data extends ReservationFormData,
>(
  context: ReservationFormSubmissionContext<Input, Data>,
  entryPackQuote: SiteToolEntryPackQuote | undefined
) =>
  Boolean(
    entryPackQuote &&
      (context.booksForSomeoneElse ||
        context.space?.siteTool?.entryPackId !== entryPackQuote.passId ||
        context.checkoutCustomer.status === "signed-out")
  );

/** Pre-checkout checks that short-circuit before touching errors or waiting. */
const guardCheckoutSubmission = <
  Input extends FieldValues,
  Data extends ReservationFormData,
>(
  context: ReservationFormSubmissionContext<Input, Data>,
  siteTool: SiteToolReservationIntent | undefined
): ReservationFormSubmission | undefined => {
  const { checkout } = context;
  if (siteTool && (checkout.preparedCheckout || !siteTool.isCurrent())) {
    return {
      status: "error",
      message: m.reservationErrorMessage({}, { locale: context.locale }),
    };
  }
  if (isEntryPackQuoteUnavailable(context, siteTool?.entryPackQuote)) {
    return {
      status: "error",
      message: m.coworkEntryPackUnavailableDescription(
        {},
        { locale: context.locale }
      ),
    };
  }
  return checkout.preparedCheckout;
};

/** Takes settled, available details to checkout or a signed-out customer to sign-in. */
const proceedToCheckout = <
  Input extends FieldValues,
  Data extends ReservationFormData,
>(
  context: ReservationFormSubmissionContext<Input, Data>,
  data: Data,
  { besidesOrderId, marketingConsentSource, siteTool }: ReservationSubmitIntent
): ReservationFormSubmission | Promise<CheckoutSubmission> => {
  const { advertisedPrice, checkout, checkoutCustomer, emailVerification } =
    context;
  if (advertisedPrice.isError || !advertisedPrice.token) {
    checkout.capturePrePaymentOutcome("transport_error");
    const message = m.reservationErrorMessage({}, { locale: context.locale });
    checkout.setSubmissionError(message);
    return { status: "error", message };
  }

  if (checkoutCustomer.status === "signed-out") {
    emailVerification.verify({
      name: data.name,
      email: data.email,
      phone: data.phone,
      billing: data.billing,
      marketingConsent: data.marketingConsent,
      ...context.space?.contactExtras?.(data),
    });
    return { status: "email-verification" };
  }

  return checkout.startCheckout({
    ...getCheckoutDetails(context, {
      advertisedPriceToken: advertisedPrice.token,
      data,
      marketingConsentSource,
      entryPackQuote: siteTool?.entryPackQuote,
    }),
    // A server from before this choice refuses a field it doesn't know.
    ...(besidesOrderId && { besidesOrderId }),
  });
};

/** Names the invalid fields; a stale selection goes back to its step. */
const rejectInvalidForm = <
  Input extends FieldValues,
  Data extends ReservationFormData,
>(
  {
    booksForSomeoneElse,
    checkout,
    checkoutStep,
    fields,
    form,
    locale,
  }: ReservationFormSubmissionContext<Input, Data>,
  errors: FieldErrors<Input>
): ReservationFormSubmission => {
  if (booksForSomeoneElse) {
    confirmReservationContactEmail(form, fields.emailConfirmation, locale);
  }
  checkout.capturePrePaymentOutcome("validation");
  const submission: ReservationFormSubmission = {
    status: "invalid",
    fields: getInvalidFormFields(errors),
  };
  // A selection that went stale since the first step is fixed there.
  if (Object.keys(errors).some((name) => !contactStepFieldNames.has(name))) {
    checkoutStep.goTo("selection");
  }
  return submission;
};

/** Validates and decodes the form once, returning its values or invalid fields. */
const validateReservationSubmission = async <
  Input extends FieldValues,
  Data extends ReservationFormData,
>(
  context: ReservationFormSubmissionContext<Input, Data>,
  event?: FormEvent<HTMLFormElement>
): Promise<
  | { readonly status: "valid"; readonly data: Data }
  | {
      readonly status: "invalid";
      readonly submission: ReservationFormSubmission;
    }
> => {
  let result:
    | { readonly status: "valid"; readonly data: Data }
    | {
        readonly status: "invalid";
        readonly submission: ReservationFormSubmission;
      } = {
    status: "invalid",
    submission: { status: "invalid", fields: [] },
  };
  await context.form.handleSubmit(
    (data) => {
      result = { status: "valid", data };
    },
    (errors) => {
      result = {
        status: "invalid",
        submission: rejectInvalidForm(context, errors),
      };
    }
  )(event);
  return result;
};

/** Waits for a pending background availability check only when not yet settled. */
const settleAvailabilityForSubmission = <
  Input extends FieldValues,
  Data extends ReservationFormData,
>(
  context: ReservationFormSubmissionContext<Input, Data>
): Promise<ReservationFormSubmissionContext<Input, Data> | undefined> =>
  context.availability.isPending && !context.availability.unavailableMessage
    ? context.awaitAvailability()
    : Promise.resolve(context);

/**
 * Submits the checkout form. The submit button and the site tool share this
 * path: validation, awaiting any background availability check still in flight,
 * then the availability and price checks and checkout.
 */
export const submitReservationForm = async <
  Input extends FieldValues,
  Data extends ReservationFormData,
>(
  context: ReservationFormSubmissionContext<Input, Data>,
  { event, ...intent }: ReservationSubmitOptions = {}
): Promise<ReservationFormSubmission> => {
  const validated = await validateReservationSubmission(context, event);
  if (validated.status !== "valid") return validated.submission;

  const guarded = guardCheckoutSubmission(context, intent.siteTool);
  if (guarded) return guarded;

  context.checkout.clearSubmissionError();
  context.checkout.clearRepeatedBooking();
  context.emailVerification.clearError();

  const emailMismatch = rejectEmailConfirmationMismatch(context);
  if (emailMismatch) return emailMismatch;

  const unavailable = rejectUnavailableSelection(context);
  if (unavailable) return unavailable;

  const settled = await settleAvailabilityForSubmission(context);
  if (!settled) {
    return {
      status: "error",
      message: m.reservationErrorMessage({}, { locale: context.locale }),
    };
  }
  if (settled === context) {
    return proceedToCheckout(context, validated.data, intent);
  }

  return finishSettledSubmission(settled, intent);
};

/** Completes a submission after a background availability check settled. */
const finishSettledSubmission = async <
  Input extends FieldValues,
  Data extends ReservationFormData,
>(
  settled: ReservationFormSubmissionContext<Input, Data>,
  intent: ReservationSubmitIntent
): Promise<ReservationFormSubmission> => {
  const guarded = guardCheckoutSubmission(settled, intent.siteTool);
  if (guarded) return guarded;

  const unavailable = rejectUnavailableSelection(settled);
  if (unavailable) return unavailable;

  // Availability settled on a later render, so re-decode the form for any
  // availability-driven adjustment (such as a required workstation) before
  // starting checkout.
  const revalidated = await validateReservationSubmission(settled);
  if (revalidated.status !== "valid") return revalidated.submission;

  return proceedToCheckout(settled, revalidated.data, intent);
};

/** Validates the selection-step fields and focuses the first invalid one. */
const validateSelectionStep = async <
  Input extends FieldValues,
  Data extends ReservationFormData,
>({
  checkout,
  fields,
  form,
}: ReservationFormSubmissionContext<Input, Data>) => {
  const values = form.getValues();
  const selectionFieldNames = fields.selection.filter(
    (name) => Object.hasOwn(values, name) && !contactStepFieldNames.has(name)
  );
  if (await form.trigger(selectionFieldNames, { shouldFocus: true })) {
    return true;
  }
  checkout.capturePrePaymentOutcome("validation");
  return false;
};

/** Validates the space picked at the first step before the contact step. */
export const continueReservationToContact = async <
  Input extends FieldValues,
  Data extends ReservationFormData,
>(
  context: ReservationFormSubmissionContext<Input, Data>
) => {
  context.checkout.clearSubmissionError();
  if (!(await validateSelectionStep(context))) return;

  const settled = await settleAvailabilityForSubmission(context);
  if (!settled) return;
  if (settled !== context && !(await validateSelectionStep(settled))) return;
  if (settled.availability.unavailableMessage) {
    settled.checkout.capturePrePaymentOutcome("availability_changed");
    return;
  }
  if (settled.advertisedPrice.isError || !settled.advertisedPrice.token) {
    return;
  }
  settled.checkoutStep.goTo("contact");
};

/** Whether the form can't submit in its current state. */
export const isReservationSubmitDisabled = <
  Input extends FieldValues,
  Data extends ReservationFormData,
>(
  {
    advertisedPrice,
    availability,
    checkout,
    checkoutCustomer,
    emailVerification,
    form,
  }: ReservationFormSubmissionContext<Input, Data>,
  isContactStep: boolean
) =>
  form.formState.isSubmitting ||
  (isContactStep &&
    (checkoutCustomer.status === "unavailable" ||
      checkoutCustomer.status === "support-required")) ||
  isCheckoutBusy(checkout, emailVerification) ||
  isSelectionUnconfirmed(advertisedPrice, availability);

const isCheckoutBusy = (
  checkout: ReservationCheckout,
  emailVerification: ReturnType<typeof useCheckoutEmailVerification>
) =>
  checkout.isSubmittingCheckout ||
  emailVerification.isVerifying ||
  checkout.hasPreparedPayRedirect;

const isSelectionUnconfirmed = (
  advertisedPrice: AdvertisedPriceState,
  availability: AvailabilityState
) =>
  Boolean(availability.unavailableMessage) ||
  advertisedPrice.isFetching ||
  // A failed refresh keeps the previous, possibly expired, token.
  advertisedPrice.isError ||
  !advertisedPrice.token;
