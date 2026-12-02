import type { PaymentReturnTarget } from "@deskohub/workspace-domain/features/checkout/payment-return-target";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Option, Schema } from "effect";
import { findOrderKind } from "../../../order/backend/order-kind";
import { WorkspaceReservationRepository } from "../../../reservation/backend/workspace-reservation.repository";
import { getPaymentReturnDestination } from "./payment-return-url";

const decodePassOrderId = Schema.decodeUnknownOption(orderIdSchema);

/** A pass purchase's app screen, when its return named one. */
const findPassAppDestination = Effect.fn(
  "checkout.paymentReturn.passAppDestination"
)(
  function* (rawOrderId: string, target: PaymentReturnTarget | undefined) {
    if (!target) return Option.none<string>();
    const orderId = Option.getOrUndefined(decodePassOrderId(rawOrderId));
    if (!orderId || (yield* findOrderKind(orderId)) !== "pass-purchase") {
      return Option.none<string>();
    }
    return Option.some(
      yield* getPaymentReturnDestination({
        kind: "pass-purchase",
        orderId,
        target,
      })
    );
  },
  Effect.catch(() =>
    Effect.logWarning("Pass payment return target lookup failed").pipe(
      Effect.as(Option.none<string>())
    )
  )
);

/** A reservation's app screen, when its checkout stored one. */
const findReservationAppDestination = Effect.fn(
  "checkout.paymentReturn.appDestination"
)(
  function* (orderId: WorkspaceReservationId) {
    const reservations = yield* WorkspaceReservationRepository;
    const target = yield* reservations.findPaymentReturnTarget(orderId);
    if (!target) return Option.none<string>();
    return Option.some(yield* getPaymentReturnDestination({ target, orderId }));
  },
  (effect, orderId) =>
    effect.pipe(
      Effect.catch((cause) =>
        Effect.logWarning(
          "Payment return target lookup failed; returning to the site status page",
          { orderId, errorTag: cause._tag }
        ).pipe(Effect.as(Option.none<string>()))
      )
    )
);

/**
 * The app screen a hosted payment's return goes to: the pass purchase's
 * named target, else the one the reservation's checkout stored. A failed
 * lookup reads as none, so the return goes to the site's status page.
 */
export const findPaymentReturnAppDestination = Effect.fn(
  "checkout.paymentReturn.findAppDestination"
)(function* (input: {
  readonly orderId: WorkspaceReservationId;
  readonly passReturnTarget?: PaymentReturnTarget | undefined;
}) {
  const pass = yield* findPassAppDestination(
    input.orderId,
    input.passReturnTarget
  );
  return Option.isSome(pass)
    ? pass
    : yield* findReservationAppDestination(input.orderId);
});
