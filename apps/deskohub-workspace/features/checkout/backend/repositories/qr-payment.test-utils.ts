import { Effect, Layer } from "effect";
import { QrPaymentRepository } from "./qr-payment.repository";

/** No order has a payment window that a card and a QR payment share. */
export const noSharedPaymentWindow = Layer.mock(QrPaymentRepository, {
  findForReservation: () => Effect.succeed(null),
  findPaymentWindow: () => Effect.succeed(null),
  findCardAttempt: () => Effect.succeed(null),
});
