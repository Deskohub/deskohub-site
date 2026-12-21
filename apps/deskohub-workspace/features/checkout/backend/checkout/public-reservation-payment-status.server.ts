import "server-only";

import { generateQrCodePngBuffer } from "@deskohub/qr-code";
import { readAuthorPaymentWindow as readPaymentWindow } from "@deskohub/workspace-backend/features/checkout/backend/checkout/public-reservation-payment-window";
import { getReusableProviderRedirectUrl } from "@deskohub/workspace-backend/features/checkout/backend/checkout/reusable-payment-attempt";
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
import { FioAccounts } from "../fio/fio-accounts.service";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import { PublicReservationAuthor } from "./public-pay-state-author.server";
import { getPublicReservationPaymentAccount } from "./public-reservation-payment-account";
import { QrPaymentsReleaseGateRequest } from "./qr-payments-release-gate.server";

export const publicReservationPaymentStatusServices = Layer.mergeAll(
  PublicReservationAuthor,
  WorkspaceReservationRepository.Live,
  QrPaymentRepository.Default.pipe(Layer.provide(WorkspaceDatabase.Default)),
  FioAccounts.Default,
  QrPaymentsReleaseGateRequest
);

export const readAuthorPaymentWindow = (orderId: WorkspaceReservationId) =>
  readPaymentWindow(orderId, getPublicReservationPaymentAccount);

/** This read can only follow the status route's existing access check. */
export const readAuthorPaymentStatus = Effect.fn(
  "checkout.readAuthorPaymentStatus"
)(function* (orderId: WorkspaceReservationId, locale: Locale) {
  const payment = yield* readAuthorPaymentWindow(orderId);
  if (!payment) return undefined;
  const { account, window } = payment;
  const expiresAt = window.expiresAt.toString();
  const payments = yield* QrPaymentRepository;
  // A QR-first checkout can start a card payment. Once a card attempt
  // exists, only a reusable hosted page can continue it.
  const card = window.cardAttemptId
    ? yield* payments.findCardAttempt(orderId)
    : null;
  const cardAvailable =
    !window.cardAttemptId ||
    Boolean(
      card &&
        card.id === window.cardAttemptId &&
        getReusableProviderRedirectUrl(card)
    );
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
