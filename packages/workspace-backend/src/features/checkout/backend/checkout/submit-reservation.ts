import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Match, Struct } from "effect";
import { RememberedReferral } from "../../../referrals/remembered-referral.service";
import { CheckoutError, CheckoutService } from "./checkout.service";
import type { AcceptedPaymentDocuments } from "./payment-submit-documents";
import {
  type PublicReservationPaymentAccount,
  readPublicPayStatePayment,
} from "./public-reservation-payment-window";

interface SubmitReservationInput {
  readonly locale: Locale;
  readonly payStateToken: string;
  readonly legalConsent?: boolean;
  /** The documents the submission accepts, recorded as its evidence. */
  readonly documents: AcceptedPaymentDocuments;
  readonly earlyPerformanceConsent?: boolean;
  readonly savedCardId?: string;
  readonly method?: "card" | "qr";
}

export const submitReservation = Effect.fn("submitWorkspaceReservation")(
  function* (
    input: SubmitReservationInput,
    getPublicReservationPaymentAccount: PublicReservationPaymentAccount,
    getReservationStatusPath: (input: {
      locale: Locale;
      orderId: WorkspaceReservationId;
    }) => string
  ) {
    const { locale } = input;
    yield* Effect.annotateLogsScoped({ locale });
    const service = yield* CheckoutService;
    const payment = {
      ...(input.savedCardId !== undefined && {
        savedCardId: input.savedCardId,
      }),
      payStateToken: input.payStateToken,
      legalConsent: input.legalConsent,
      documents: input.documents,
      earlyPerformanceConsent: input.earlyPerformanceConsent,
    };
    const method = input.method;
    const defaultAccount =
      method && (yield* getPublicReservationPaymentAccount());
    const selectedPayment =
      method &&
      (yield* readPublicPayStatePayment(
        { payStateToken: payment.payStateToken, locale },
        defaultAccount,
        getPublicReservationPaymentAccount
      ).pipe(
        Effect.mapError(
          (cause) =>
            new CheckoutError({
              code: "checkout_failed",
              message: "The signed-in reservation author is required.",
              cause,
            })
        )
      ));
    if (
      (method === "qr" && selectedPayment?.kind === "card_only") ||
      (!selectedPayment && (defaultAccount || method === "qr"))
    ) {
      return yield* new CheckoutError({
        code: "checkout_failed",
        message: "The selected payment method is unavailable.",
      });
    }
    const checkout = yield* method && selectedPayment?.kind === "account"
      ? service.startReservationPayment(
          {
            ...payment,
            method,
            fio: { accountKey: selectedPayment.accountKey },
          },
          locale
        )
      : service.createHostedPaymentCheckout(payment, locale);

    if (method === "qr" && checkout.status === "redirect" && !checkout.paid) {
      return yield* new CheckoutError({
        code: "checkout_failed",
        message: "The selected payment method is unavailable.",
      });
    }

    // The signed-in author follows the status page by session, so the
    // checkout sets no access cookie of its own.
    // A paid order records any carried referral, and the booker's first paid
    // order closes their referral window. Booking for someone else keeps the
    // booker's code.
    if (checkout.status === "redirect" && checkout.paid) {
      const remembered = yield* RememberedReferral;
      yield* remembered.forgetIfSettled({ kind: "order", paid: true });
    }

    yield* Effect.logInfo("Workspace checkout started");

    return toSiteCheckoutResult(checkout, locale, getReservationStatusPath);
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.tapError(() =>
        Effect.logError("Workspace checkout submission failed")
      )
    )
);

type ReservationPaymentCheckout = Effect.Success<
  ReturnType<CheckoutService["Service"]["startReservationPayment"]>
>;

/**
 * What the Pay page's form reads from a submission. The checkout's sealed
 * token, its expiry and the order id serve the customer HTTP API; the
 * browser follows `freshPayUrl` and `statusUrl` instead.
 */
const toSiteCheckoutResult = (
  checkout: ReservationPaymentCheckout,
  locale: Locale,
  getReservationStatusPath: (input: {
    locale: Locale;
    orderId: WorkspaceReservationId;
  }) => string
) =>
  Match.value(checkout).pipe(
    Match.discriminatorsExhaustive("status")({
      qr_pending: ({ orderId, status }) => ({
        status,
        statusUrl: getReservationStatusPath({ locale, orderId }),
      }),
      redirect: (redirect) =>
        Struct.pick(redirect, ["status", "redirectUrl", "statusUrl", "paid"]),
      pricing_changed: (changed) =>
        Struct.pick(changed, [
          "status",
          "changedKeys",
          "freshSummary",
          "freshPayUrl",
        ]),
      in_progress: (inProgress) => Struct.pick(inProgress, ["status"]),
    })
  );
