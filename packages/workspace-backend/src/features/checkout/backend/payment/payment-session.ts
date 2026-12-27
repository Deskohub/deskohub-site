import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { PaymentReturnTarget } from "@deskohub/workspace-domain/features/checkout/payment-return-target";
import type {
  OrderId,
  OrderKind,
} from "@deskohub/workspace-domain/features/order/order";
import { Context, Data, Duration, Effect } from "effect";
import { CheckoutAnalytics } from "../analytics/checkout-analytics.service";
import { CheckoutError } from "../checkout/checkout-error";
import {
  isProviderPaymentAttempt,
  type PaymentAttempt,
  type ProviderPaymentAttempt,
  paymentAttemptLogFields,
} from "../repositories/payment-attempt.repository";
import type { PaymentLifecycleRepositoryError } from "../repositories/payment-lifecycle.repository";
import { lifecycleStateError } from "../repositories/payment-lifecycle-state";
import type { PaymentAdmission } from "./order-payment-handler";
import {
  OrderPaymentHandlers,
  type PaymentAdmissionDetailsFor,
} from "./order-payment-handlers.service";
import {
  findProviderOrder,
  type PaymentCustomer,
  type PaymentProvider,
  type PaymentProviderAdapter,
  PaymentProviderError,
  PaymentProviders,
  type PaymentReference,
  type PaymentSessionInput,
  type RetriedPaymentAttempt,
  type SavedCardPayment,
} from "./payment-provider";
import { unpaidOutcomeColumns } from "./unpaid-outcome";

type AdmitHostedAttempt = (input: {
  readonly provider: PaymentProvider;
  readonly providerOrderId: string;
}) => Effect.Effect<PaymentAttempt, PaymentLifecycleRepositoryError>;

/**
 * The provider holds the order of an attempt nobody got a page for. Its page
 * may exist, so no other is created and the attempt keeps its hold.
 */
export class HostedPaymentOrderExistsError extends Data.TaggedError(
  "HostedPaymentOrderExistsError"
)<{ readonly message: string }> {}

/** How long a customer waits for the provider to say whether it has an order. */
export const hostedPaymentOrderLookupDeadline = Duration.seconds(3);

/** Whether the provider holds the order, asked now. */
const holdsProviderOrder = (
  adapter: Pick<PaymentProviderAdapter, "lookup">,
  reference: PaymentReference
) =>
  findProviderOrder(adapter, reference).pipe(
    Effect.map((order) => order !== null),
    Effect.timeoutOrElse({
      duration: hostedPaymentOrderLookupDeadline,
      orElse: () =>
        Effect.fail(
          new PaymentProviderError({
            message: "The payment provider did not answer in time.",
          })
        ),
    }),
    Effect.tapError((cause) =>
      Effect.logWarning("Hosted payment order lookup failed", { cause })
    )
  );

/**
 * Sends a creation again for an order the provider just said it doesn't
 * hold. What the provider does with a repeated order id is unverified, so
 * nothing relies on it: a page's address exists only in its creation's
 * answer, and an attempt takes only one page (`attachProviderSession`). A
 * refusal may mean that the earlier request went through after all: it ends
 * the attempt only once the provider confirms that it still holds no order.
 */
const createAgain = <A>(
  create: Effect.Effect<A, PaymentProviderError>,
  holdsOrder: Effect.Effect<boolean, PaymentProviderError>
) =>
  create.pipe(
    Effect.catchIf(
      (error) => error.creationRejection !== undefined,
      (error) =>
        holdsOrder.pipe(
          Effect.orElseSucceed(() => true),
          Effect.flatMap((unproven) =>
            Effect.fail(
              unproven || error.creationRejection?.unpaidOutcome
                ? new PaymentProviderError({
                    message: error.message,
                    cause: error.cause,
                    ...(error.creationFailureStatus !== undefined && {
                      creationFailureStatus: error.creationFailureStatus,
                    }),
                  })
                : error
            )
          )
        )
    )
  );

/**
 * Creates an attempt's page. When the provider answers with a fault of its
 * own and then says that it holds no such order, creates it once more.
 */
const createOnceMoreAfterFault = <A>(
  create: Effect.Effect<A, PaymentProviderError>,
  holdsOrder: Effect.Effect<boolean, PaymentProviderError>
) =>
  create.pipe(
    Effect.catchIf(
      (error) => error.creationFaulted === true,
      Effect.fnUntraced(function* (error: PaymentProviderError) {
        const found = yield* holdsOrder.pipe(Effect.orElseSucceed(() => true));
        if (found) return yield* error;
        yield* Effect.logWarning(
          "Hosted payment page creation repeated after a provider fault",
          { providerStatus: error.creationFailureStatus }
        );
        return yield* createAgain(create, holdsOrder);
      })
    )
  );

/** Starts a hosted payment for a prepared order using the lifecycle operations of its kind. */
export const makeStartPaymentSession = (
  getNotificationUrl: (
    provider: PaymentProvider
  ) => Effect.Effect<string, CheckoutError>,
  getCheckoutPayReturnUrl: (
    locale: Locale,
    orderId: OrderId,
    provider: PaymentProvider,
    outcome?: "cancelled",
    passReturnTarget?: PaymentReturnTarget
  ) => Effect.Effect<string, CheckoutError>
) =>
  Effect.fn("startPaymentSession")(function* <
    Kind extends OrderKind,
    PrepareError,
    PrepareServices,
  >(
    input: Omit<PaymentAdmission<PaymentAdmissionDetailsFor<Kind>>, "details"> &
      (
        | {
            readonly details: PaymentAdmissionDetailsFor<Kind>;
            readonly admitProvider?: never;
            readonly unopenedAttempt?: never;
          }
        | {
            readonly details?: never;
            readonly admitProvider: AdmitHostedAttempt;
            readonly unopenedAttempt?: never;
          }
        | {
            readonly details?: never;
            readonly admitProvider?: never;
            /**
             * An admitted attempt whose page creation failed: its page is
             * created now, unless the provider holds its order after all
             * (`isUnopenedPaymentAttempt`).
             */
            readonly unopenedAttempt: ProviderPaymentAttempt;
          }
      ) & {
        readonly kind: Kind;
        readonly scheduledContract?: PaymentSessionInput["scheduledContract"];
        readonly passReturnTarget?: PaymentReturnTarget;
        readonly correlationId: string;
        readonly customer: PaymentCustomer;
        readonly savedCard?: SavedCardPayment;
        readonly retriedAttempt?: RetriedPaymentAttempt | undefined;
        readonly beforeAttempt: Effect.Effect<
          void,
          PrepareError,
          PrepareServices
        >;
      }
  ) {
    // Nexi's hosted session has one recurrence slot. Reject this combination
    // before payment-attempt admission so a CIT charge can't be stranded
    // while trying to create a separate MIT renewal contract.
    if (input.savedCard && input.scheduledContract) {
      return yield* new CheckoutError({
        code: "checkout_failed",
        message: "A saved-card payment cannot enroll a scheduled contract.",
      });
    }

    const { byKind } = yield* OrderPaymentHandlers;
    const providers = yield* PaymentProviders;
    const { unopenedAttempt } = input;
    const provider = unopenedAttempt
      ? unopenedAttempt.provider
      : yield* providers.selectForCustomer(
          input.customer,
          input.retriedAttempt
        );
    if (input.savedCard && provider !== "nexi") {
      return yield* new CheckoutError({
        code: "checkout_failed",
        message: "Saved cards require Nexi.",
      });
    }
    const adapter = providers.forAttempt(provider);
    const analytics = yield* CheckoutAnalytics;
    const handler = byKind[input.kind];
    if (!handler) {
      return yield* new CheckoutError({
        code: "checkout_failed",
        message: "The order kind does not support payment.",
      });
    }
    const notificationUrl = yield* getNotificationUrl(provider);
    const passReturnTarget =
      input.kind === "pass-purchase" ? input.passReturnTarget : undefined;
    const resultUrl = yield* getCheckoutPayReturnUrl(
      input.locale,
      input.orderId,
      provider,
      undefined,
      passReturnTarget
    );
    const cancelUrl = yield* getCheckoutPayReturnUrl(
      input.locale,
      input.orderId,
      provider,
      "cancelled",
      passReturnTarget
    );
    const prepared = yield* adapter.prepareSession({
      ...(unopenedAttempt && {
        providerOrderId: unopenedAttempt.providerOrderId,
      }),
      ...(input.scheduledContract && {
        scheduledContract: input.scheduledContract,
      }),
      ...(input.savedCard && { savedCard: input.savedCard }),
      amount: input.amount,
      customer: input.customer,
      locale: input.locale,
      correlationId: input.correlationId,
      notificationUrl,
      resultUrl,
      cancelUrl,
    });
    yield* Effect.annotateLogsScoped(prepared.logFields ?? {});
    yield* Effect.logDebug("Checkout provider session inputs prepared");

    yield* input.beforeAttempt;

    const holdsOrder = holdsProviderOrder(adapter, {
      providerOrderId: prepared.providerOrderId,
      correlationId: input.correlationId,
    });
    if (unopenedAttempt && (yield* holdsOrder)) {
      return yield* new HostedPaymentOrderExistsError({
        message: "The payment provider already holds the attempt's order.",
      });
    }

    // Once the attempt exists, finish creating and attaching its hosted
    // page even when the action deadline passes. Nexi has no idempotency
    // key, so cutting the request off would leave an ambiguous `created`
    // attempt; the Nexi request timeout still bounds this section.
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const admitAttempt = () => {
          if (input.unopenedAttempt) {
            return Effect.succeed<PaymentAttempt>(input.unopenedAttempt);
          }
          return input.admitProvider
            ? input.admitProvider({
                provider,
                providerOrderId: prepared.providerOrderId,
              })
            : handler.admitProvider({
                orderId: input.orderId,
                amount: input.amount,
                locale: input.locale,
                details: input.details,
                provider,
                providerOrderId: prepared.providerOrderId,
                retriedAttempt: input.retriedAttempt,
              });
        };
        const attempt = yield* admitAttempt();
        if (
          input.admitProvider &&
          isProviderPaymentAttempt(attempt) &&
          attempt.provider === provider &&
          attempt.providerOrderId !== prepared.providerOrderId
        ) {
          if (
            !input.savedCard &&
            attempt.state === "pending" &&
            attempt.providerRedirectUrl &&
            attempt.securityToken
          ) {
            return {
              attachedAttempt: attempt,
              reused: true as const,
              hostedPaymentPage: {
                providerOrderId: attempt.providerOrderId,
                hostedPage: attempt.providerRedirectUrl,
                securityToken: attempt.securityToken,
              },
            };
          }
          return yield* lifecycleStateError(
            "startPaymentSession",
            { type: "paymentAttemptId", id: attempt.id },
            "The existing hosted payment page is not available yet."
          );
        }
        if (
          !isProviderPaymentAttempt(attempt) ||
          attempt.provider !== provider ||
          attempt.providerOrderId !== prepared.providerOrderId
        ) {
          return yield* new CheckoutError({
            code: "checkout_failed",
            message: "Hosted payment attempt configuration is invalid.",
          });
        }
        yield* Effect.annotateLogsScoped(paymentAttemptLogFields(attempt));
        yield* Effect.logInfo(
          unopenedAttempt
            ? "Checkout payment attempt without a page resumed"
            : "Checkout payment attempt created"
        );

        yield* Effect.logInfo(
          provider === "nexi"
            ? "Nexi hosted payment page creation started"
            : "Mock hosted payment page creation started"
        );
        const createPage = unopenedAttempt
          ? createAgain(prepared.create, holdsOrder)
          : createOnceMoreAfterFault(prepared.create, holdsOrder);
        const hostedPaymentPage = yield* createPage.pipe(
          Effect.tapError(
            Effect.fnUntraced(function* (cause) {
              const providerStatus = cause.creationFailureStatus;
              if (!cause.creationRejection) {
                yield* Effect.logError(
                  "Ambiguous hosted payment page creation failure retained the active attempt",
                  {
                    orderId: input.orderId,
                    paymentAttemptId: attempt.id,
                    providerStatus,
                  }
                );
                if (providerStatus === undefined) return;
                // The session's own failure is the answer, recorded or not.
                yield* handler
                  .recordSessionFailure({ id: attempt.id, providerStatus })
                  .pipe(
                    Effect.catch((recordingCause) =>
                      Effect.logWarning(
                        "Hosted payment page creation failure could not be recorded",
                        { ...paymentAttemptLogFields(attempt), recordingCause }
                      )
                    )
                  );
                return;
              }
              const { creationRejection } = cause;
              const requestNotSent =
                creationRejection.unpaidOutcome === "request_not_sent";
              const fallback =
                requestNotSent &&
                (yield* providers.selectForCustomer(input.customer, {
                  id: attempt.id,
                  provider,
                  state: "failed",
                  unpaidOutcome: "fallback_eligible",
                })) === "mock";
              const transition = yield* handler.markTerminal({
                id: attempt.id,
                orderId: input.orderId,
                state: "failed",
                ...(fallback
                  ? unpaidOutcomeColumns("fallback_eligible")
                  : creationRejection),
                ...(providerStatus !== undefined && { providerStatus }),
                // Never an attempt another request has given its page.
                fromAttemptStates: ["created"],
                ...(requestNotSent && { requireTransition: true }),
              });
              if (transition.changed) {
                yield* analytics.paymentFailed({
                  attempt: transition.attempt,
                  failureReason: creationRejection.failureCode,
                  timestamp: transition.timestamp,
                });
              }
            })
          )
        );
        // Not the page itself: its URL and security token are secrets.
        yield* Effect.annotateLogsScoped({
          providerOrderId: hostedPaymentPage.providerOrderId,
        });
        if (hostedPaymentPage.providerOrderId !== attempt.providerOrderId) {
          return yield* new CheckoutError({
            code: "checkout_failed",
            message: "The payment provider returned an unexpected order ID.",
          });
        }
        yield* Effect.logInfo(
          provider === "nexi"
            ? "Nexi hosted payment page creation completed"
            : "Mock hosted payment page creation completed"
        );

        yield* Effect.logInfo("Checkout hosted payment page attach started");
        const attachedAttempt = yield* handler
          .attachProviderSession({
            id: attempt.id,
            securityToken: hostedPaymentPage.securityToken,
            // Shared Pay links and reservation recipients can reopen stored
            // pages. Only the authenticated payer may receive this card's URL.
            providerRedirectUrl: input.savedCard
              ? null
              : hostedPaymentPage.hostedPage,
          })
          .pipe(
            Effect.tapError((cause) =>
              Effect.logError("Checkout hosted payment page attach failed", {
                ...paymentAttemptLogFields(attempt),
                cause,
              })
            )
          );
        return { attachedAttempt, hostedPaymentPage };
      })
    );
  });

/**
 * Starts hosted payments with the callback URLs of the runtime that serves
 * them. A pass purchase's payment takes it from its runtime.
 */
export class PaymentSessions extends Context.Service<
  PaymentSessions,
  { readonly start: ReturnType<typeof makeStartPaymentSession> }
>()("@deskohub-workspace/checkout/PaymentSessions") {}
