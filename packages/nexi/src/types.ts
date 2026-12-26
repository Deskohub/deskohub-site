import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { isMatchingSecret } from "@deskohub/secret-comparison";
import { type Duration, Effect, Schema } from "effect";

export const nexiMinorUnitExponent = 2;

export const NexiOrderIdSchema = Schema.NonEmptyString.pipe(
  Schema.brand("NexiOrderId")
).annotate({
  identifier: "NexiOrderId",
  description: "Opaque order identifier assigned to a Nexi payment.",
});
export type NexiOrderId = typeof NexiOrderIdSchema.Type;

export const NexiCorrelationIdSchema = Schema.NonEmptyString.pipe(
  Schema.brand("NexiCorrelationId")
).annotate({
  identifier: "NexiCorrelationId",
  description: "Correlation identifier sent with Nexi API requests.",
});
export type NexiCorrelationId = typeof NexiCorrelationIdSchema.Type;

export const NexiOperationIdSchema = Schema.NonEmptyString.pipe(
  Schema.brand("NexiOperationId")
).annotate({
  identifier: "NexiOperationId",
  description: "Opaque identifier assigned to a Nexi payment operation.",
});
export type NexiOperationId = typeof NexiOperationIdSchema.Type;

export const NexiWebhookEventIdSchema = Schema.NonEmptyString.pipe(
  Schema.brand("NexiWebhookEventId")
).annotate({
  identifier: "NexiWebhookEventId",
  description:
    "Stable Nexi webhook event identifier, supplied by Nexi or deterministically derived from its payload.",
});
export type NexiWebhookEventId = typeof NexiWebhookEventIdSchema.Type;

export const NexiCustomerReferenceSchema = Schema.NonEmptyString.pipe(
  Schema.brand("NexiCustomerReference")
).annotate({
  identifier: "NexiCustomerReference",
  description: "Merchant customer reference supplied to Nexi.",
});
export type NexiCustomerReference = typeof NexiCustomerReferenceSchema.Type;

const decodeNexiWebhookEventId = Schema.decodeUnknownSync(
  NexiWebhookEventIdSchema
);
const decodeNexiOperationId = Schema.decodeUnknownSync(NexiOperationIdSchema);

export const NexiCurrencySchema = Schema.Literals(["CZK", "EUR"]).annotate({
  identifier: "NexiCurrency",
  description:
    "Nexi amount currency code. Supported settlement currencies depend on the merchant configuration.",
});
export type NexiCurrency = Schema.Schema.Type<typeof NexiCurrencySchema>;

export const NexiContractFrequencyDaysSchema = Schema.Int.check(
  Schema.isGreaterThan(0)
)
  .check(Schema.isLessThanOrEqualTo(9999))
  .pipe(Schema.brand("NexiContractFrequencyDays"))
  .annotate({
    identifier: "NexiContractFrequencyDays",
    description:
      "Positive number of days between merchant-initiated scheduled payments, capped at Nexi's four-digit contract frequency limit.",
  });
export type NexiContractFrequencyDays = Schema.Schema.Type<
  typeof NexiContractFrequencyDaysSchema
>;
export const nexiContractFrequencyDays = Schema.decodeUnknownSync(
  NexiContractFrequencyDaysSchema
);

export const NexiAmountSchema = Schema.Struct({
  amount: Schema.String.check(
    Schema.isPattern(/^[1-9][0-9]*$/, {
      description: "Positive integer minor-unit/scaled amount string.",
    })
  ),
  currency: NexiCurrencySchema,
}).annotate({
  identifier: "NexiAmount",
  description: "Nexi API amount shape with ISO 4217 alphabetic currency code.",
});

export type NexiAmount = Schema.Schema.Type<typeof NexiAmountSchema>;

export const NexiWebhookOperationSchema = Schema.Struct({
  orderId: NexiOrderIdSchema,
  operationId: Schema.optional(NexiOperationIdSchema),
  operationType: Schema.optional(Schema.String),
  operationResult: Schema.optional(Schema.String),
  operationTime: Schema.optional(Schema.String),
  operationAmount: Schema.optional(Schema.String),
  operationCurrency: Schema.optional(Schema.String),
}).annotate({
  identifier: "NexiWebhookOperation",
  description:
    "Official Nexi webhook operation payload fields required by Deskohub payment processing.",
});

export type NexiWebhookOperation = Schema.Schema.Type<
  typeof NexiWebhookOperationSchema
>;

export const NexiWebhookNotificationSchema = Schema.Struct({
  eventId: Schema.optional(NexiWebhookEventIdSchema),
  eventTime: Schema.optional(Schema.String),
  securityToken: Schema.optional(Schema.String),
  operation: NexiWebhookOperationSchema,
}).annotate({
  identifier: "NexiWebhookNotification",
  description:
    "Official Nexi webhook notification envelope. Schema.Struct decodes only declared fields, so sensitive provider extras are tolerated but not returned in the typed value.",
});

export type NexiWebhookNotification = Schema.Schema.Type<
  typeof NexiWebhookNotificationSchema
>;

const decodeUnknownNexiWebhookNotification = Schema.decodeUnknownEffect(
  NexiWebhookNotificationSchema
);

export type NexiWebhookEventIdentitySource = "provider" | "derived";

export interface NexiWebhookEventIdentity {
  readonly eventId: NexiWebhookEventId;
  readonly source: NexiWebhookEventIdentitySource;
}

/**
 * Nexi marks the notification security token optional, so `absent` is not a
 * rejection: callers must verify such a notification against the order API
 * before acting on it. A present token that differs from the issued one, or
 * any token for a payment that was never issued one, is a `mismatch`.
 */
export type NexiWebhookSecurityTokenStatus = "absent" | "match" | "mismatch";

export interface NexiWebhookSecurityTokenCheck {
  readonly status: NexiWebhookSecurityTokenStatus;
}

export type NexiFailureStatusKind = "cancelled" | "expired" | "failed";

export interface NexiPaymentMetadata {
  readonly providerOperationId?: NexiOperationId;
  readonly providerStatus?: string;
}

const cleanOptionalString = (value: string | undefined) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

const cleanOptionalNexiWebhookEventId = (
  value: NexiWebhookEventId | undefined
) => {
  const cleaned = cleanOptionalString(value);
  return cleaned ? decodeNexiWebhookEventId(cleaned) : undefined;
};

const cleanOptionalNexiOperationId = (value: NexiOperationId | undefined) => {
  const cleaned = cleanOptionalString(value);
  return cleaned ? decodeNexiOperationId(cleaned) : undefined;
};

export const normalizeNexiWebhookNotification = (
  notification: NexiWebhookNotification
): NexiWebhookNotification => ({
  eventId: cleanOptionalNexiWebhookEventId(notification.eventId),
  eventTime: cleanOptionalString(notification.eventTime),
  securityToken: cleanOptionalString(notification.securityToken),
  operation: {
    orderId: notification.operation.orderId,
    operationId: cleanOptionalNexiOperationId(
      notification.operation.operationId
    ),
    operationType: cleanOptionalString(notification.operation.operationType),
    operationResult: cleanOptionalString(
      notification.operation.operationResult
    ),
    operationTime: cleanOptionalString(notification.operation.operationTime),
    operationAmount: cleanOptionalString(
      notification.operation.operationAmount
    ),
    operationCurrency: cleanOptionalString(
      notification.operation.operationCurrency
    ),
  },
});

export const decodeNexiWebhookNotification = (payload: Schema.Json) =>
  decodeUnknownNexiWebhookNotification(payload).pipe(
    Effect.map(normalizeNexiWebhookNotification)
  );

export const deriveNexiWebhookEventIdentity = (
  notification: NexiWebhookNotification
): NexiWebhookEventIdentity => {
  const normalized = normalizeNexiWebhookNotification(notification);
  const explicitEventId = normalized.eventId;
  if (explicitEventId) return { eventId: explicitEventId, source: "provider" };

  const operation = normalized.operation;
  return {
    eventId: decodeNexiWebhookEventId(
      [
        "nexi",
        operation.orderId,
        operation.operationId ?? "no-operation-id",
        operation.operationType ?? "no-operation-type",
        operation.operationResult ?? "no-operation-result",
        normalized.eventTime ?? operation.operationTime ?? "no-operation-time",
        operation.operationAmount ?? "no-operation-amount",
        operation.operationCurrency ?? "no-operation-currency",
      ].join(":")
    ),
    source: "derived",
  };
};

export const checkNexiWebhookSecurityToken = (input: {
  readonly notificationSecurityToken: string | undefined;
  readonly expectedSecurityToken: string | null | undefined;
}): NexiWebhookSecurityTokenCheck => {
  const notificationSecurityToken = cleanOptionalString(
    input.notificationSecurityToken
  );
  if (!notificationSecurityToken) return { status: "absent" };

  const expectedSecurityToken = cleanOptionalString(
    input.expectedSecurityToken ?? undefined
  );
  return {
    status:
      expectedSecurityToken &&
      isMatchingSecret(notificationSecurityToken, expectedSecurityToken)
        ? "match"
        : "mismatch",
  };
};

/**
 * `cancelled` is only the customer's own choice to leave the payment. A void
 * gives back money that was already held, which staff or Nexi do, so it is a
 * failed payment like a refund.
 */
export const classifyNexiFailureStatus = (
  providerStatus: string | undefined
): NexiFailureStatusKind => {
  const normalized = cleanOptionalString(providerStatus)?.toUpperCase();
  if (["CANCELED", "CANCELLED"].includes(normalized ?? "")) {
    return "cancelled";
  }
  if (["EXPIRED", "TIMEOUT", "TIMED_OUT"].includes(normalized ?? "")) {
    return "expired";
  }
  return "failed";
};

export const getNexiPaymentMetadata = (
  verification: PaymentVerificationResult
): NexiPaymentMetadata => ({
  providerOperationId: verification.provider.operationId,
  providerStatus:
    verification.provider.orderStatus ??
    (verification.provider.captureExecuted ? "capture_executed" : undefined),
});

export const NexiContractIdSchema = Schema.NonEmptyString.check(
  Schema.isMaxLength(18)
)
  .pipe(Schema.brand("NexiContractId"))
  .annotate({
    identifier: "NexiContractId",
    description: "Nexi oneclick contract identifier for a saved card.",
  });
export type NexiContractId = typeof NexiContractIdSchema.Type;

export const nexiContractTypes = [
  "MIT_UNSCHEDULED",
  "MIT_SCHEDULED",
  "CIT",
] as const;
export type NexiContractType = (typeof nexiContractTypes)[number];

const isNexiContractId = Schema.is(NexiContractIdSchema);
const isNexiContractType = Schema.is(Schema.Literals(nexiContractTypes));

/** The card circuits a saved card can show. */
export const nexiPaymentCircuits = [
  "VISA",
  "MC",
  "AMEX",
  "DINERS",
  "MAESTRO",
  "BANCOMAT_PAY",
  "GOOGLE_PAY",
  "APPLE_PAY",
] as const;
export type NexiPaymentCircuit = (typeof nexiPaymentCircuits)[number];

const isNexiPaymentCircuit = Schema.is(Schema.Literals(nexiPaymentCircuits));

/** A known card circuit in uppercase, with MASTERCARD shortened to MC. */
export const normalizeNexiPaymentCircuit = (
  paymentCircuit: string
): NexiPaymentCircuit | undefined => {
  const circuit = paymentCircuit.trim().toUpperCase();
  if (circuit === "MASTERCARD") return "MC";
  return isNexiPaymentCircuit(circuit) ? circuit : undefined;
};

/** At most four digits after the last mask character, e.g. `411111******1111`. */
const maskedInstrumentSuffixPattern = /\*[\s-]*(\d{1,4})$/;

/**
 * The trailing digits of a masked instrument such as `***6152`, or
 * `undefined` for an unmasked value or more than four trailing digits.
 */
export const getNexiMaskedInstrumentSuffix = (
  paymentInstrumentInfo: string
): string | undefined =>
  maskedInstrumentSuffixPattern.exec(paymentInstrumentInfo.trim())?.[1];

export interface NexiCardContract {
  readonly contractId: NexiContractId;
  readonly contractType: NexiContractType;
  readonly circuit?: NexiPaymentCircuit;
  /** Trailing digits of a masked instrument, e.g. "6152" for ***6152. */
  readonly maskedInstrumentSuffix?: string;
}

/**
 * The saved card a Nexi contract entry describes, or `undefined` when the
 * entry lacks a valid contract identifier or contract type. Only the masked
 * suffix of the instrument is kept.
 */
export const toNexiCardContract = (contract: {
  readonly contractId?: string;
  readonly contractType?: string;
  readonly paymentCircuit?: string;
  readonly paymentInstrumentInfo?: string;
}): NexiCardContract | undefined => {
  const contractId = contract.contractId?.trim();
  const { contractType } = contract;
  if (!isNexiContractId(contractId) || !isNexiContractType(contractType)) {
    return undefined;
  }
  const circuit =
    contract.paymentCircuit === undefined
      ? undefined
      : normalizeNexiPaymentCircuit(contract.paymentCircuit);
  const maskedInstrumentSuffix =
    contract.paymentInstrumentInfo === undefined
      ? undefined
      : getNexiMaskedInstrumentSuffix(contract.paymentInstrumentInfo);
  return {
    contractId,
    contractType,
    ...(circuit && { circuit }),
    ...(maskedInstrumentSuffix && { maskedInstrumentSuffix }),
  };
};

export interface ListNexiCustomerContractsInput {
  readonly customerId: NexiCustomerReference;
  readonly correlationId: NexiCorrelationId;
}

export interface DeactivateNexiContractInput {
  readonly contractId: NexiContractId;
  readonly correlationId: NexiCorrelationId;
}

/** A customer-initiated card contract for a hosted verification or payment. */
export interface NexiHostedCardContract {
  readonly action: "CONTRACT_CREATION" | "SUBSEQUENT_PAYMENT";
  /**
   * The customer Nexi lists the contract under: the reference the caller
   * passes to `listCustomerContracts`. It overrides `customer.id`.
   */
  readonly customerReference: NexiCustomerReference;
  readonly contractId: NexiContractId;
  readonly contractType: "CIT";
}

/** A scheduled MIT contract created alongside a paid customer checkout. */
export interface NexiScheduledContractEnrollment {
  /** Initial paid membership enrollment or zero-value replacement verification. */
  readonly purpose: "initial" | "replacement";
  /** Customer reference passed to Nexi contract listing and payment APIs. */
  readonly customerReference: NexiCustomerReference;
  readonly contractId: NexiContractId;
  /** Nexi requires scheduled charge intervals to be at least this many days. */
  readonly contractFrequencyDays: NexiContractFrequencyDays;
  /** Optional ISO 8601 contract expiry timestamp supplied by Nexi. */
  readonly contractExpiryDate?: string;
}

export interface CreateHostedPaymentPageInput {
  readonly orderId: NexiOrderId;
  readonly correlationId: NexiCorrelationId;
  /** Integer minor-unit/scaled amount string, e.g. "5000" for 50.00. */
  readonly amount: string;
  readonly currency: NexiCurrency;
  readonly locale: SupportedLocale;
  readonly resultUrl: string;
  readonly cancelUrl: string;
  readonly notificationUrl: string;
  readonly customer?: HostedPaymentCustomer;
  /** Verify a new card or pay with one the customer explicitly selected. */
  readonly contract?: NexiHostedCardContract;
  /** Creates an MIT_SCHEDULED contract during a paid hosted payment. */
  readonly scheduledContractEnrollment?: NexiScheduledContractEnrollment;
}

export interface CreateMerchantInitiatedPaymentInput {
  readonly correlationId: NexiCorrelationId;
  readonly contractId: NexiContractId;
  readonly orderId: NexiOrderId;
  /** Positive amount and currency for the new MIT order. */
  readonly amount: NexiAmount;
  readonly customerReference?: NexiCustomerReference;
  readonly customField?: string;
}

/** An accepted MIT request may still be pending and must be reconciled by order ID. */
export interface CreateMerchantInitiatedPaymentResult {
  /** Accepted for processing, which still requires order reconciliation. */
  readonly status: "submitted";
  readonly orderId: NexiOrderId;
  readonly operation?: NexiOperation;
}

export interface HostedPaymentCustomer {
  readonly id?: NexiCustomerReference;
  readonly name: string;
  readonly email?: string;
  readonly mobilePhone?: {
    readonly countryCallingCode: string;
    readonly nationalNumber: string;
  };
}

export interface VerifyPaymentOutcomeInput {
  readonly orderId: NexiOrderId;
  readonly correlationId: NexiCorrelationId;
  /** Integer minor-unit/scaled amount string, matching the submitted order amount. */
  readonly amount: string;
  readonly currency?: NexiCurrency;
  /** Null for a payment without a payment page, which has no token to compare. */
  readonly securityToken: string | null;
  /**
   * Bounds the order lookup, retries included. Without it, retryable failures
   * are retried until the retry policy gives up.
   */
  readonly deadline?: Duration.Input;
  /**
   * Keeps trying long enough to outlast a short Nexi outage. Only for work no
   * customer waits on.
   */
  readonly patient?: boolean;
}

export type PaymentOutcomeStatus = "success" | "failure" | "pending";

/**
 * What is left of the money an order's payments took:
 *
 * - `kept`: a captured payment of at least the expected amount.
 * - `returned`: nothing, it all went back to the cardholder.
 * - `partly_returned`: some went back, or how much did isn't certain.
 * - `not_captured`: no captured money, though an authorization may hold some.
 */
export type NexiPaymentMoney =
  | "kept"
  | "returned"
  | "partly_returned"
  | "not_captured";

export interface ProviderPaymentFacts {
  readonly orderId: NexiOrderId;
  readonly operationId?: NexiOperationId;
  readonly operationCount: number;
  /** Every operation was declined or is known to be unfinished. */
  readonly operationsHoldNoMoney: boolean;
  readonly money: NexiPaymentMoney;
  readonly amount?: string;
  readonly currency?: string;
  readonly authorizedAmount?: string;
  readonly capturedAmount?: string;
  readonly orderStatus?: string;
  readonly captureExecuted: boolean;
}

export interface PaymentVerificationResult {
  readonly status: PaymentOutcomeStatus;
  readonly provider: ProviderPaymentFacts;
  readonly mismatches: ReadonlyArray<
    "orderId" | "amount" | "currency" | "securityToken"
  >;
}

export interface GetNexiOrderInput {
  readonly orderId: NexiOrderId;
  readonly correlationId: NexiCorrelationId;
}

export interface ListNexiOrdersInput {
  readonly correlationId: NexiCorrelationId;
  readonly fromTime?: string;
  readonly toTime?: string;
  readonly maxRecords?: number;
}

export interface GetNexiOperationInput {
  readonly correlationId: NexiCorrelationId;
  readonly operationId: NexiOperationId;
}

export interface ListNexiOperationsInput {
  readonly correlationId: NexiCorrelationId;
  readonly fromTime?: string;
  readonly toTime?: string;
  readonly maxRecords?: number;
  readonly channel?: string;
  readonly operationType?: string;
}

export interface NexiOperation {
  readonly orderId?: NexiOrderId;
  readonly operationId?: NexiOperationId;
  readonly channel?: string;
  readonly operationType?: string;
  readonly operationResult?: string;
  readonly operationTime?: string;
  readonly amount?: string;
  readonly currency?: string;
  readonly cancelledOperationId?: NexiOperationId;
}

export interface NexiOrder {
  readonly orderId: NexiOrderId;
  readonly amount?: string;
  readonly currency?: string;
  readonly authorizedAmount?: string;
  readonly capturedAmount?: string;
  readonly lastOperationTime?: string;
  readonly lastOperationType?: string;
  readonly operations: readonly NexiOperation[];
  /** The order identity and payment status supplied by the detail response. */
  readonly reportedStatus?: {
    readonly orderId: NexiOrderId;
    readonly authorizedAmount?: string | undefined;
    readonly capturedAmount?: string | undefined;
    readonly lastOperationTime?: string | undefined;
    readonly lastOperationType?: string | undefined;
  };
}
