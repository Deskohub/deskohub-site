import type { CheckoutUnavailableReason } from "@deskohub/workspace-domain/features/checkout/checkout-unavailable-reason";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Data } from "effect";
import type { SignedPayState } from "./pay-state";

export type { CheckoutUnavailableReason };

/**
 * A Pay state's order can't be paid now. `restartKind` is the reservation
 * kind a customer starts again with; `paidOrderId` is set when the order is
 * already paid, so a resubmitted Pay state can lead to it.
 */
export class CheckoutUnavailableError extends Data.TaggedError(
  "CheckoutUnavailableError"
)<{
  readonly orderId: WorkspaceReservationId;
  readonly reason: CheckoutUnavailableReason;
  readonly restartKind: SignedPayState["reservation"]["kind"];
  readonly paidOrderId?: WorkspaceReservationId;
}> {}
