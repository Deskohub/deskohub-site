import { PayableCheckout } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payable-checkout.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { PaymentAttemptRepository } from "../repositories/payment-attempt.repository";

export {
  PayableCheckout,
  type PayableCheckoutReadError,
  type PayableReservation,
} from "@deskohub/workspace-backend/features/checkout/backend/checkout/payable-checkout.service";

export const payableCheckoutFromReservations =
  PayableCheckout.fromReservationReads(WorkspaceReservationRepository);

export const localPayableCheckout = payableCheckoutFromReservations.pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspaceReservationRepository.Live,
      PaymentAttemptRepository.Default.pipe(
        Layer.provide(WorkspaceDatabase.Default)
      ),
      WorkspaceDotyposLayer,
      SealedStateKeys.Default
    )
  )
);
