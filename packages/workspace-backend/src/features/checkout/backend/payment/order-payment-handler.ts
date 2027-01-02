import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type {
  OrderFulfillmentState,
  OrderId,
  OrderPaymentState,
} from "@deskohub/workspace-domain/features/order/order";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import type { Effect } from "effect";
import type { PaymentAttemptUnpaidOutcome } from "../../../../db/schema";
import type { PaymentAttempt } from "../repositories/payment-attempt.repository";
import type { PaymentLifecycleRepositoryError } from "../repositories/payment-lifecycle.repository";
import type {
  NonTerminalPaymentAttemptState,
  PaymentLifecycleTransition,
} from "../repositories/payment-lifecycle-state";
import type {
  PaymentProvider,
  RetriedPaymentAttempt,
} from "./payment-provider";

export interface PaymentOrder {
  readonly id: OrderId;
  readonly correlationId: string;
  readonly activePaymentAttemptId: PaymentAttemptId | null;
  readonly paymentState: OrderPaymentState;
  readonly fulfillmentState: OrderFulfillmentState;
  readonly logFields: Readonly<Record<string, string | null | undefined>>;
}

export interface PaymentAdmission<Details> {
  readonly orderId: OrderId;
  readonly amount: Money;
  readonly locale: Locale;
  readonly details: Details;
}

interface PaymentOutcome {
  readonly orderId: OrderId;
  readonly id: PaymentAttemptId;
  readonly webhookEventId?: string;
  readonly providerOperationId?: string;
  readonly providerStatus?: string;
}

export interface OrderPaymentHandler {
  readonly load: (
    orderId: OrderId
  ) => Effect.Effect<PaymentOrder | null, Error>;
  readonly markPaid: (
    input: PaymentOutcome & {
      readonly paidAt: Temporal.Instant;
    }
  ) => Effect.Effect<
    PaymentLifecycleTransition,
    PaymentLifecycleRepositoryError
  >;
  readonly markTerminal: (
    input: PaymentOutcome & {
      readonly state: "failed" | "cancelled" | "expired";
      readonly failureCode: string;
      readonly unpaidOutcome?: PaymentAttemptUnpaidOutcome | null;
      readonly unconfirmedRenewalCharge?: boolean;
      readonly fromAttemptStates?: readonly NonTerminalPaymentAttemptState[];
      readonly requireTransition?: boolean;
    }
  ) => Effect.Effect<
    PaymentLifecycleTransition,
    PaymentLifecycleRepositoryError
  >;
  readonly fulfill: (orderId: OrderId) => Effect.Effect<void, Error>;
  readonly scheduleFulfillment: (input: {
    readonly orderId: OrderId;
    readonly paymentAttemptId?: PaymentAttemptId;
  }) => Effect.Effect<void>;
  readonly resumeRecovery: (input: {
    readonly orderId: OrderId;
    readonly paymentAttemptId: PaymentAttemptId;
    readonly requeue?: boolean;
  }) => Effect.Effect<boolean, Error>;
  readonly startRecovery: (
    input: Omit<PaymentOutcome, "id"> & {
      readonly paymentAttemptId: PaymentAttemptId;
      readonly verifiedPaidAt: Temporal.Instant;
    }
  ) => Effect.Effect<void, Error>;
}

export interface AdmittingOrderPaymentHandler<Details>
  extends OrderPaymentHandler {
  /** Admit the attempt and freeze its accounting data in the same transaction. */
  readonly admitProvider: (
    input: PaymentAdmission<Details> & {
      readonly provider: PaymentProvider;
      readonly providerOrderId: string;
      readonly retriedAttempt?: RetriedPaymentAttempt | undefined;
    }
  ) => Effect.Effect<PaymentAttempt, PaymentLifecycleRepositoryError>;
  readonly admitInternal: (
    input: PaymentAdmission<Details>
  ) => Effect.Effect<
    PaymentLifecycleTransition,
    PaymentLifecycleRepositoryError
  >;
  readonly attachProviderSession: (input: {
    readonly id: PaymentAttemptId;
    readonly securityToken: string;
    readonly providerRedirectUrl: string | null;
  }) => Effect.Effect<PaymentAttempt, PaymentLifecycleRepositoryError>;
  /** Stores why the provider session of a still `created` attempt failed. */
  readonly recordSessionFailure: (input: {
    readonly id: PaymentAttemptId;
    readonly providerStatus: string;
  }) => Effect.Effect<void, PaymentLifecycleRepositoryError>;
}
