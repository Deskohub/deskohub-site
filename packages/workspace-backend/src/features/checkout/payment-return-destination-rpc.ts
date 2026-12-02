import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Option } from "effect";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { findPaymentReturnAppDestination } from "./backend/checkout/payment-return-app-destination";

/** The app screen a hosted payment returns to, if any; lookups fail soft. */
export const paymentReturnDestinationRpc = ({
  orderId,
  passReturnTarget,
}: {
  readonly orderId: string;
  readonly passReturnTarget?: "native-app" | "web-app";
}) =>
  findPaymentReturnAppDestination({
    orderId: workspaceReservationIdSchema.make(orderId),
    passReturnTarget,
  }).pipe(
    Effect.map(
      Option.match({
        onNone: () => ({}),
        onSome: (destination) => ({ destination }),
      })
    ),
    Effect.provide(WorkspaceReservationRepository.Default)
  );
