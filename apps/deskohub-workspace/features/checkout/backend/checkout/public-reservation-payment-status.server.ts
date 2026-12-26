import "server-only";

import { generateQrCodePngBuffer } from "@deskohub/qr-code";
import { findReopenablePaymentPage } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-page-reopening";
import { readAuthorPaymentWindow as readPaymentWindow } from "@deskohub/workspace-backend/features/checkout/backend/checkout/public-reservation-payment-window";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import type { CheckoutQrPayment } from "@/features/checkout/components/checkout-qr-payment-details";
import { createReservationPaymentQrPayload } from "@/features/checkout/reservation-payment-qr";
import type { Locale } from "@/features/i18n";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { formatMoney } from "@/shared/money/money";
import { formatInstantDateTime } from "@/shared/utils/date-time-format";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";
import { currentPreciseInstant } from "@/shared/utils/temporal";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import {
  livePaymentPageProviderStatus,
  PaymentPageProviderStatus,
} from "./payment-page-provider-status";
import { PublicReservationAuthor } from "./public-pay-state-author.server";
import {
  getPublicReservationPaymentAccount,
  publicReservationPaymentAccountServices,
} from "./public-reservation-payment-account";

/** A bank that can't be asked must not hide the order's QR payment. */
const paymentPageStatus = livePaymentPageProviderStatus.pipe(
  Layer.catchCause((cause) =>
    Layer.effect(
      PaymentPageProviderStatus,
      Effect.logWarning("Payment page provider status unavailable", {
        cause,
      }).pipe(Effect.as({ observe: () => Effect.succeed("unknown" as const) }))
    )
  )
);

export const publicReservationPaymentStatusServices = Layer.mergeAll(
  paymentPageStatus,
  PublicReservationAuthor,
  WorkspaceReservationRepository.Live,
  QrPaymentRepository.Default.pipe(Layer.provide(WorkspaceDatabase.Default)),
  publicReservationPaymentAccountServices
);

export const readAuthorPaymentWindow = (orderId: WorkspaceReservationId) =>
  readPaymentWindow(orderId, getPublicReservationPaymentAccount);

/** This read can only follow the status route's existing access check. */
export const readAuthorPaymentStatus = Effect.fn(
  "checkout.readAuthorPaymentStatus"
)(function* (orderId: WorkspaceReservationId, locale: Locale) {
  const payment = yield* readAuthorPaymentWindow(orderId);
  if (!payment) return undefined;
  const { account, reservation, window } = payment;
  const expiresAt = window.expiresAt.toString();
  const payments = yield* QrPaymentRepository;
  // A QR-first checkout can start a card payment. Once a card attempt
  // exists, only a hosted page the bank still keeps open can continue it.
  const card = window.cardAttemptId
    ? yield* payments.findCardAttempt(orderId)
    : null;
  const cardAvailable =
    !window.cardAttemptId ||
    (card?.id === window.cardAttemptId &&
      !(
        "closed" in
        (yield* findReopenablePaymentPage({
          attempt: card,
          reservation,
          cutoff: window.expiresAt,
        }))
      ));
  if (!window.qrAttemptId) return { cardAvailable, expiresAt };

  const qr = yield* payments.findForReservation(orderId);
  if (
    !qr ||
    qr.accountKey !== account.accountKey ||
    !/^\d{1,10}$/.test(qr.variableSymbol)
  )
    return undefined;

  const payload = createReservationPaymentQrPayload({
    account,
    amount: qr.amount,
    variableSymbol: qr.variableSymbol,
  });
  const png = yield* Effect.promise(() =>
    generateQrCodePngBuffer(payload, {
      darkColor: "#000000ff",
      lightColor: "#ffffffff",
      margin: 4,
      width: 352,
    })
  );
  if (
    Temporal.Instant.compare(window.expiresAt, yield* currentPreciseInstant) <=
    0
  )
    return undefined;
  const accountNumber = account.accountPrefix
    ? `${account.accountPrefix}-${account.accountNumber}/${account.bankCode}`
    : `${account.accountNumber}/${account.bankCode}`;

  return {
    cardAvailable,
    expiresAt,
    qrPayment: {
      accountNumber,
      amount: formatMoney(qr.amount, locale),
      deadline: formatInstantDateTime({
        instant: window.expiresAt,
        locale,
        timeZone: workspaceSiteConstants.location.timeZone,
      }),
      expiresAt,
      qrCodeSource: `data:image/png;base64,${png.toString("base64")}`,
      variableSymbol: qr.variableSymbol,
    } satisfies CheckoutQrPayment,
  };
});
