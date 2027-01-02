import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type {
  NexiHostedCardContract,
  NexiScheduledContractEnrollment,
} from "@deskohub/nexi";
import type { PaymentProvider } from "@deskohub/workspace-domain/features/checkout/payment-provider";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { Context, Data, type Duration, Effect } from "effect";
import { CheckoutError } from "../checkout/checkout-error";
import type { PaymentAttempt } from "../repositories/payment-attempt.repository";

export type { PaymentProvider } from "@deskohub/workspace-domain/features/checkout/payment-provider";
export type PaymentProviderMode = PaymentProvider | "fallback";
export type ProviderPaymentFailureCode = `${PaymentProvider}_${string}`;
export type RetriedPaymentAttempt = Pick<
  PaymentAttempt,
  "id" | "provider" | "state" | "unpaidOutcome"
>;

export interface PaymentCustomer {
  readonly id?: string;
  readonly name: string;
  readonly email?: string;
  readonly mobilePhone?: {
    readonly countryCallingCode: string;
    readonly nationalNumber: string;
  };
}

export type SavedCardPayment = Pick<
  NexiHostedCardContract,
  "customerReference" | "contractId"
>;

export interface PaymentSessionInput {
  readonly scheduledContract?: NexiScheduledContractEnrollment;
  readonly savedCard?: SavedCardPayment;
  readonly amount: Money;
  readonly customer: PaymentCustomer;
  readonly locale: Locale;
  readonly correlationId: string;
  readonly resultUrl: string;
  readonly cancelUrl: string;
  readonly notificationUrl: string;
}

interface HostedPaymentSession {
  readonly providerOrderId: string;
  readonly securityToken: string;
  readonly hostedPage: string;
}

interface PreparedPaymentSession {
  readonly logFields?: Readonly<Record<string, string>>;
  readonly providerOrderId: string;
  readonly create: Effect.Effect<HostedPaymentSession, PaymentProviderError>;
}

export interface PaymentReference {
  readonly providerOrderId: string;
  readonly correlationId: string;
}

export interface VerifyPayment extends PaymentReference {
  readonly amount: Money;
  /** Null for a payment without a payment page. */
  readonly securityToken: string | null;
  readonly deadline?: Duration.Input;
  /** Outlasts a short provider outage. Only where no customer waits. */
  readonly patient?: boolean;
}

interface PaymentProviderOrder {
  readonly hasActivity: boolean;
  readonly canRetry: boolean;
  /** The provider corroborates that the marked attempt never reached authorization. */
  readonly canFallback?: boolean;
  readonly diagnostics?: {
    readonly lastOperationType?: string | undefined;
    readonly operations: readonly string[];
  };
  readonly refund?: {
    readonly amount: number;
    readonly lastRefundedAt?: string;
    readonly operationIds: readonly string[];
    readonly refundCount?: number;
  };
}

interface PaymentVerificationDetails {
  readonly providerOperationId?: string;
  readonly providerStatus?: string;
  readonly providerOrderStatus?: string;
  readonly mismatches: readonly string[];
  readonly hasActivity: boolean;
  /**
   * The provider reports money authorized or captured, or a payment state that
   * doesn't rule it out.
   */
  readonly mayHoldMoney: boolean;
  /**
   * The payment's money went back to the customer. A payment whose money all
   * went back is a `failure`, and one refunded in part stays `pending`: only
   * staff can tell what it still pays for. Neither is ever a `success`.
   */
  readonly moneyReturned?: "fully" | "partly" | undefined;
  /** The provider confirms that this session ended and can no longer settle. */
  readonly closedWithoutPayment?: true;
}

export type PaymentVerification = PaymentVerificationDetails &
  (
    | { readonly status: "success" | "pending" }
    | {
        readonly status: "failure";
        readonly terminalState: "failed" | "cancelled" | "expired";
        readonly failureCode: ProviderPaymentFailureCode;
      }
  );

export class PaymentProviderError extends Data.TaggedError(
  "PaymentProviderError"
)<{
  readonly message: string;
  readonly cause?: unknown;
  readonly notFound?: boolean;
  readonly invalidInput?: boolean;
  /**
   * Why creating a session failed, stored as the attempt's provider status.
   * A closed classification: never provider text, which may echo customer
   * data.
   */
  readonly creationFailureStatus?: string;
  /**
   * The provider answered the creation with a fault of its own, so it can be
   * asked at once whether it created the order all the same.
   */
  readonly creationFaulted?: boolean;
  /** The provider definitely created nothing, so the attempt ends. */
  readonly creationRejection?: {
    readonly failureCode: ProviderPaymentFailureCode;
    readonly unpaidOutcome?: "request_not_sent";
  };
}> {
  /**
   * The payment page wasn't created and its attempt stays open, so paying
   * again asks the provider for the page once more. A refusal ends it.
   */
  get pageCanBeAskedForAgain() {
    return this.creationRejection === undefined;
  }
}

export interface PaymentProviderAdapter {
  readonly unconfirmedSessionFailureCode: ProviderPaymentFailureCode;
  readonly prepareSession: (
    input: PaymentSessionInput & {
      /** The order of an attempt whose page was never created; else a new one. */
      readonly providerOrderId?: string;
    }
  ) => Effect.Effect<PreparedPaymentSession, CheckoutError>;
  readonly lookup: (
    input: PaymentReference & { readonly expectedAmount?: Money }
  ) => Effect.Effect<PaymentProviderOrder, PaymentProviderError>;
  readonly verify: (
    input: VerifyPayment
  ) => Effect.Effect<PaymentVerification, PaymentProviderError>;
}

/** An inactive provider may still be named on a stored attempt. */
export const unavailablePaymentProvider = (
  unconfirmedSessionFailureCode: ProviderPaymentFailureCode,
  message: string,
  sessionMessage = message
): PaymentProviderAdapter => {
  const refuse = () => Effect.fail(new PaymentProviderError({ message }));
  return {
    unconfirmedSessionFailureCode,
    prepareSession: () =>
      Effect.fail(
        new CheckoutError({ code: "checkout_failed", message: sessionMessage })
      ),
    lookup: refuse,
    verify: refuse,
  };
};

/** The provider's order, or `null` when the provider says it holds none. */
export const findProviderOrder = (
  adapter: Pick<PaymentProviderAdapter, "lookup">,
  reference: PaymentReference
) =>
  adapter.lookup(reference).pipe(
    Effect.catchIf(
      (error) => error.notFound === true,
      () => Effect.succeed(null)
    )
  );

export class PaymentProviders extends Context.Service<
  PaymentProviders,
  {
    readonly activeProviders: readonly PaymentProvider[];
    readonly selectForCustomer: (
      customer: PaymentCustomer,
      retriedAttempt?: RetriedPaymentAttempt
    ) => Effect.Effect<PaymentProvider, CheckoutError>;
    readonly forAttempt: (provider: PaymentProvider) => PaymentProviderAdapter;
  }
>()("PaymentProviders") {}
