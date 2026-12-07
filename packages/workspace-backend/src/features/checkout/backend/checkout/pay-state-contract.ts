import {
  type SupportedLocale as Locale,
  supportedLocales as locales,
} from "@deskohub/i18n/locale-registry";
import {
  checkoutSessionIdSchema,
  type PaymentAttemptId,
  paymentAttemptIdSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import {
  type CheckoutSummaryChangedKeys,
  checkoutSummaryChangedKeysSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-summary";
import {
  getPayStateBinding,
  type PayStateBindingSchema,
} from "@deskohub/workspace-domain/features/checkout/pay-state-binding";
import {
  type CanonicalPromotionCode,
  canonicalPromotionCodeSchema,
  type DiscountId,
  discountIdSchema,
} from "@deskohub/workspace-domain/features/discounts/contracts";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { nonNegativeMoneyCodec } from "@deskohub/workspace-domain/shared/money/money";
import {
  type Instant,
  instantStringSchema,
  unixTimestampSecondsSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Schema } from "effect";
import { sealedStateKeyIdSchema } from "../../../../shared/sealed-state";

export const signedPayStateEnvelopeSchema = Schema.Struct({
  kid: sealedStateKeyIdSchema,
  iat: unixTimestampSecondsSchema,
  exp: unixTimestampSecondsSchema,
  locale: Schema.Literals(locales),
  orderId: workspaceReservationIdSchema,
  bookedAt: instantStringSchema,
  /**
   * When the order's reservation hold ends: its stored deadline, copied into
   * every reissue. Tokens issued before the claim existed lack it; their
   * deadline is read from the reservation.
   */
  holdExpiresAt: Schema.optional(instantStringSchema),
  checkoutSessionId: Schema.optional(checkoutSessionIdSchema),
  /**
   * `order`: issued for an existing order (a payment retry) and accepted
   * while that order is still the current one of its checkout session,
   * without the session's raw id. Absent: bound to `checkoutSessionId`.
   */
  binding: Schema.optional(Schema.Literal("order")),
  /**
   * The attempt whose ended payment an order-bound state retries; present
   * exactly when `binding` is `order`. The state pays only while the order
   * awaits that retry (no attempt active), so it can't start a second payment
   * after the retry's own.
   */
  retriedAttemptId: Schema.optional(paymentAttemptIdSchema),
  acceptedTotal: nonNegativeMoneyCodec,
  submittedCode: Schema.optional(canonicalPromotionCodeSchema),
  submittedCodeDiscountId: Schema.optional(discountIdSchema),
  requestedDiscountCode: Schema.optional(canonicalPromotionCodeSchema),
  /**
   * Referral code applied for this order. It prices the invitation while it
   * stays eligible, and its attribution is recorded only when the order is
   * paid.
   */
  referralCode: Schema.optional(canonicalPromotionCodeSchema),
  changedKeys: Schema.optional(checkoutSummaryChangedKeysSchema),
});

export type SignedPayStateEnvelope = typeof signedPayStateEnvelopeSchema.Type;

export type BuildSignedPayStateBindingInput = {
  readonly checkoutSessionId?: typeof checkoutSessionIdSchema.Type;
  /**
   * `order` binds the state to `orderId` alone, for a payment retry; it
   * excludes `checkoutSessionId` (building such a state fails).
   */
  readonly binding?: "order";
  /** The attempt an order-bound state retries; required with `binding`. */
  readonly retriedAttemptId?: PaymentAttemptId;
};

type BuildSignedPayStateBaseInput = BuildSignedPayStateBindingInput & {
  readonly locale: Locale;
  readonly orderId: typeof workspaceReservationIdSchema.Type;
  /** Moment the reservation was submitted; calendar sales are evaluated at it. */
  readonly bookedAt: Instant;
  /** The reservation's stored hold deadline; reissuing never moves it. */
  readonly holdExpiresAt: Instant;
  readonly requestedDiscountCode?: CanonicalPromotionCode;
  readonly referralCode?: CanonicalPromotionCode;
  readonly changedKeys?: CheckoutSummaryChangedKeys;
  readonly ttlMilliseconds?: number;
};

export type PayStateSubmittedCodeMetadata =
  | {
      readonly submittedCode: CanonicalPromotionCode;
      readonly submittedCodeDiscountId: DiscountId;
    }
  | {
      readonly submittedCode?: never;
      readonly submittedCodeDiscountId?: never;
    };

export const getSubmittedCodeMetadata = (input: {
  readonly submittedCode?: CanonicalPromotionCode;
  readonly submittedCodeDiscountId?: DiscountId;
}): PayStateSubmittedCodeMetadata =>
  input.submittedCode !== undefined &&
  input.submittedCodeDiscountId !== undefined
    ? {
        submittedCode: input.submittedCode,
        submittedCodeDiscountId: input.submittedCodeDiscountId,
      }
    : {};

export type BuildSignedPayStateCommonInput = BuildSignedPayStateBaseInput &
  PayStateSubmittedCodeMetadata;

export const buildSignedPayStateEnvelope = (
  envelope: Omit<
    SignedPayStateEnvelope,
    | "acceptedTotal"
    | "checkoutSessionId"
    | "binding"
    | "retriedAttemptId"
    | "submittedCode"
    | "submittedCodeDiscountId"
    | "requestedDiscountCode"
    | "referralCode"
    | "changedKeys"
  >,
  input: BuildSignedPayStateCommonInput,
  acceptedTotal: SignedPayStateEnvelope["acceptedTotal"]
): SignedPayStateEnvelope => ({
  ...envelope,
  acceptedTotal,
  ...(input.checkoutSessionId !== undefined && {
    checkoutSessionId: input.checkoutSessionId,
  }),
  ...(input.binding !== undefined && { binding: input.binding }),
  ...(input.retriedAttemptId !== undefined && {
    retriedAttemptId: input.retriedAttemptId,
  }),
  ...(input.submittedCode !== undefined && {
    submittedCode: input.submittedCode,
  }),
  ...(input.submittedCodeDiscountId !== undefined && {
    submittedCodeDiscountId: input.submittedCodeDiscountId,
  }),
  ...(input.requestedDiscountCode !== undefined && {
    requestedDiscountCode: input.requestedDiscountCode,
  }),
  ...(input.referralCode !== undefined && {
    referralCode: input.referralCode,
  }),
  ...(input.changedKeys !== undefined && {
    changedKeys: {
      sectionKeys: [...input.changedKeys.sectionKeys],
      itemKeys: [...input.changedKeys.itemKeys],
    },
  }),
});

export {
  findPayStateAttemptRefusal,
  getPayStateBinding,
} from "@deskohub/workspace-domain/features/checkout/pay-state-binding";

type PayStateBindingFields = typeof PayStateBindingSchema.Type;

/** A Pay state issued to retry the payment of one existing order. */
export const isOrderBoundPayState = (state: PayStateBindingFields) =>
  getPayStateBinding(state)?.kind === "order";

/**
 * The binding a state issued from `state` keeps: its checkout session, or
 * its order for a payment retry. Every reissue (price review, discount code,
 * referral) spreads it instead of naming `checkoutSessionId`.
 */
export const getPayStateBindingInput = (
  state: PayStateBindingFields
): BuildSignedPayStateBindingInput => ({
  ...(state.checkoutSessionId !== undefined && {
    checkoutSessionId: state.checkoutSessionId,
  }),
  ...(state.binding !== undefined && { binding: state.binding }),
  ...(state.retriedAttemptId !== undefined && {
    retriedAttemptId: state.retriedAttemptId,
  }),
});
