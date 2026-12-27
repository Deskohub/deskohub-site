import * as m from "@deskohub/i18n/administration/paraglide/messages";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import {
  formatMoney,
  type Money,
  moneyWithValue,
} from "../../shared/money/money";
import type {
  PaymentAttemptState,
  PaymentRefundState,
  paymentProviders,
} from "../checkout/payment-attempt-states";

type PaymentProvider = (typeof paymentProviders)[number];

/** The payment attempt facts these labels read. */
type PresentedPaymentAttempt = {
  readonly provider: PaymentProvider;
  readonly refundState: PaymentRefundState;
  readonly state: PaymentAttemptState;
  /** Absent from a server older than the field. */
  readonly abandoned?: boolean | undefined;
};

export const needsNexiRefund = ({
  provider,
  refundState,
}: Pick<PresentedPaymentAttempt, "provider" | "refundState">) =>
  provider === "nexi" && refundState === "required";

export const getRefundAmountDue = (
  target: Money,
  refundedValue: number | null
): Money =>
  moneyWithValue(Math.max(0, target.value - (refundedValue ?? 0)), target);

/** A raw Nexi code in English words, as the administration API shows it. */
export const formatProviderCode = (value: string) =>
  value
    .toLowerCase()
    .split("_")
    .map((part) => `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}`)
    .join(" ");

const providerValueMessages = {
  BACKOFFICE: m.administrationProviderChannelBackoffice,
  ECOMMERCE: m.administrationProviderChannelEcommerce,
  POS: m.administrationProviderChannelPos,
  AUTHORIZATION: m.administrationProviderOperationTypeAuthorization,
  CANCEL: m.administrationProviderOperationTypeCancel,
  CAPTURE: m.administrationProviderOperationTypeCapture,
  REFUND: m.administrationProviderOperationTypeRefund,
  VOID: m.administrationProviderOperationTypeVoid,
  AUTHORIZED: m.administrationProviderResultAuthorized,
  CANCELED: m.administrationProviderResultCancelled,
  CANCELLED: m.administrationProviderResultCancelled,
  DECLINED: m.administrationProviderResultDeclined,
  DENIED: m.administrationProviderResultDenied,
  DENIED_BY_RISK: m.administrationProviderResultDeniedByRisk,
  EXECUTED: m.administrationProviderResultExecuted,
  FAILED: m.administrationProviderResultFailed,
  PENDING: m.administrationProviderResultPending,
  REFUNDED: m.administrationProviderResultRefunded,
  THREEDS_FAILED: m.administrationProviderResultThreeDSecureFailed,
  THREEDS_VALIDATED: m.administrationProviderResultThreeDSecureValidated,
  VOIDED: m.administrationProviderResultVoided,
} as const;

const isKnownProviderCode = (
  code: string
): code is keyof typeof providerValueMessages =>
  Object.hasOwn(providerValueMessages, code);

/** A Nexi channel, operation type, or result in the route locale; unknown codes keep their English words. */
export const getProviderValueLabel = (value: string, locale: Locale) => {
  const code = value.toUpperCase();
  return isKnownProviderCode(code)
    ? providerValueMessages[code]({}, { locale })
    : formatProviderCode(value);
};

const operationFailureResults = new Set([
  "CANCELED",
  "CANCELLED",
  "DECLINED",
  "DENIED",
  "DENIED_BY_RISK",
  "FAILED",
  "REFUNDED",
  "THREEDS_FAILED",
  "VOIDED",
]);

const operationWarningTypes = new Set(["CANCEL", "REFUND", "VOID"]);

/** The results that mean an operation type went through as intended. */
const operationSuccessResults = new Map<string, ReadonlySet<string>>([
  ["AUTHORIZATION", new Set(["AUTHORIZED", "EXECUTED"])],
  ["CAPTURE", new Set(["EXECUTED"])],
]);

const isWarningOperation = (
  type: string | undefined,
  result: string | undefined
) =>
  (result !== undefined && operationFailureResults.has(result)) ||
  (type !== undefined && operationWarningTypes.has(type));

const isSuccessfulOperation = (
  type: string | undefined,
  result: string | undefined
) =>
  type !== undefined &&
  result !== undefined &&
  (operationSuccessResults.get(type)?.has(result) ?? false);

export const getProviderOperationTimelineTone = (
  operationType: string | undefined,
  operationResult: string | undefined
): "neutral" | "positive" | "warning" => {
  const type = operationType?.toUpperCase();
  const result = operationResult?.toUpperCase();
  if (isWarningOperation(type, result)) {
    return "warning";
  }
  return isSuccessfulOperation(type, result) ? "positive" : "neutral";
};

/** Whether the hold cleanup gave up on the payment after the local payment window. */
export const isAbandonedPayment = (
  payment: Pick<PresentedPaymentAttempt, "abandoned">
) => payment.abandoned === true;

/**
 * The payment's progress as operators read it in summaries: every way an
 * attempt can end without money is "Unsuccessful", except the hold cleanup
 * releasing it after the local payment window, which is "Abandoned".
 */
export const getAdministrationPaymentStateLabel = (
  payment: Pick<PresentedPaymentAttempt, "abandoned" | "state">,
  locale: Locale
) => {
  if (isAbandonedPayment(payment)) {
    return m.administrationPaymentStateAbandoned({}, { locale });
  }
  switch (payment.state) {
    case "created":
      return m.administrationPaymentStateStarted({}, { locale });
    case "pending":
      return m.administrationPaymentStatePending({}, { locale });
    case "paid":
      return m.administrationPaymentStatePaid({}, { locale });
    case "failed":
    case "cancelled":
    case "expired":
      return m.administrationPaymentStateUnsuccessful({}, { locale });
  }
};

/** The exact local attempt state, as the order reconciliation shows it. */
export const getAdministrationPaymentAttemptStateLabel = (
  state: PaymentAttemptState,
  locale: Locale
) => {
  switch (state) {
    case "created":
      return m.administrationPaymentAttemptStateCreated({}, { locale });
    case "pending":
      return m.administrationPaymentAttemptStatePending({}, { locale });
    case "paid":
      return m.administrationPaymentAttemptStatePaid({}, { locale });
    case "failed":
      return m.administrationPaymentAttemptStateFailed({}, { locale });
    case "cancelled":
      return m.administrationPaymentAttemptStateCancelled({}, { locale });
    case "expired":
      return m.administrationPaymentAttemptStateExpired({}, { locale });
  }
};

/** The recorded refund, full or partial, in words; null while there is none. */
export const getAdministrationRefundLabel = (
  payment: Pick<PresentedPaymentAttempt, "refundState"> & {
    readonly amount: Money;
    readonly refundedAmount: Money | null;
    readonly refundedAt: string | null;
  },
  locale: Locale
) => {
  const { amount, refundState, refundedAmount, refundedAt } = payment;
  if (refundState !== "refunded" || !refundedAmount || !refundedAt) return null;
  return refundedAmount.value < amount.value
    ? m.administrationPaymentStatusPartiallyRefunded(
        { amount: formatMoney(refundedAmount, locale) },
        { locale }
      )
    : m.administrationPaymentStatusRefunded({}, { locale });
};

/** An order's payment status: its recorded refund, else its exact local state. */
export const getAdministrationOrderPaymentStatusLabel = (
  payment: Parameters<typeof getAdministrationRefundLabel>[0] &
    Pick<PresentedPaymentAttempt, "state">,
  locale: Locale
) =>
  getAdministrationRefundLabel(payment, locale) ??
  getAdministrationPaymentAttemptStateLabel(payment.state, locale);

/** How the payment is collected: online through Nexi, or included at no charge. */
export const getAdministrationPaymentProviderLabel = (
  provider: PaymentProvider,
  locale: Locale
) =>
  provider === "internal"
    ? m.administrationPaymentProviderIncluded({}, { locale })
    : m.administrationPaymentProviderOnline({}, { locale });
