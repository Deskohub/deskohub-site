import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import {
  NEXI_FALLBACK_ELIGIBLE_FAILURE_CODE,
  NEXI_HPP_REQUEST_NOT_SENT_FAILURE_CODE,
} from "@deskohub/workspace-domain/features/checkout/payment-fallback";
import type { PaymentReturnTarget } from "@deskohub/workspace-domain/features/checkout/payment-return-target";
import type {
  OrderId,
  OrderKind,
} from "@deskohub/workspace-domain/features/order/order";
import { Context, Effect } from "effect";
import { CheckoutAnalytics } from "../analytics/checkout-analytics.service";
import { CheckoutError } from "../checkout/checkout-error";
import {
  isProviderPaymentAttempt,
  type PaymentAttempt,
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
  type PaymentCustomer,
  type PaymentProvider,
  PaymentProviders,
  type PaymentSessionInput,
  type RetriedPaymentAttempt,
  type SavedCardPayment,
} from "./payment-provider";

type AdmitHostedAttempt = (input: {
  readonly provider: PaymentProvider;
  readonly providerOrderId: string;
}) => Effect.Effect<PaymentAttempt, PaymentLifecycleRepositoryError>;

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
          }
        | {
            readonly details?: never;
            readonly admitProvider: AdmitHostedAttempt;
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
    const provider = yield* providers.selectForCustomer(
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

    // Once the attempt exists, finish creating and attaching its hosted
    // page even when the action deadline passes. Nexi has no idempotency
    // key, so cutting the request off would leave an ambiguous `created`
    // attempt; the Nexi request timeout still bounds this section.
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const attempt = yield* input.admitProvider !== undefined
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
        yield* Effect.logInfo("Checkout payment attempt created");

        yield* Effect.logInfo(
          provider === "nexi"
            ? "Nexi hosted payment page creation started"
            : "Mock hosted payment page creation started"
        );
        const hostedPaymentPage = yield* prepared.create.pipe(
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
              const { failureCode } = cause.creationRejection;
              const requestNotSent =
                failureCode === NEXI_HPP_REQUEST_NOT_SENT_FAILURE_CODE;
              const fallback =
                requestNotSent &&
                (yield* providers.selectForCustomer(input.customer, {
                  id: attempt.id,
                  provider,
                  state: "failed",
                  failureCode: NEXI_FALLBACK_ELIGIBLE_FAILURE_CODE,
                })) === "mock";
              const transition = yield* handler.markTerminal({
                id: attempt.id,
                orderId: input.orderId,
                state: "failed",
                failureCode: fallback
                  ? NEXI_FALLBACK_ELIGIBLE_FAILURE_CODE
                  : failureCode,
                ...(providerStatus !== undefined && { providerStatus }),
                ...(requestNotSent && {
                  fromAttemptStates: ["created"],
                  requireTransition: true,
                }),
              });
              if (transition.changed) {
                yield* analytics.paymentFailed({
                  attempt: transition.attempt,
                  failureReason: failureCode,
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
