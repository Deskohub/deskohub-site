import type { Layer } from "effect";
import type { AccountingDocumentSnapshots } from "../../accounting/accounting-document-snapshots";
import type { CoworkPassesReleaseGate } from "../../passes/backend/cowork-passes-release-gate";
import type { PassDayMoves } from "../../passes/backend/unlimited-pass-day-moves";
import type { ReservationHolds } from "../../reservation/backend/reservation-holds.service";
import type { WorkspaceAvailabilityLive } from "../../reservation/backend/workspace-availability.service";
import type { OpenSpaceTableMoves } from "../../team-table/backend/open-space-table-moves";
import type { TeamTableHoldClaims } from "../../team-table/backend/team-table-hold-claims";
import type { TeamTableInventory } from "../../team-table/backend/team-table-inventory";
import type { makeCheckoutServiceLayer } from "./checkout/checkout.service";
import type { FioPollWake } from "./fio/fio-poll-wake.service";
import type { PaymentRetryHoldService } from "./holds/payment-retry-hold.service";
import type { ReservationHoldCleanupService } from "./holds/reservation-hold-cleanup.service";
import type { LatePaymentRecoveryService } from "./payment/late-payment-recovery.service";
import type { PaymentLifecycleRepository } from "./repositories/payment-lifecycle.repository";
import type { QrPaymentRepository } from "./repositories/qr-payment.repository";
import type { WorkspaceTableAssignmentService } from "./reservation/workspace-table-assignment.service";

/** The services an assembly may leave out of `Built` without a type error. */
type Omittable<Built extends Layer.Any, Service> = Exclude<
  Service,
  Layer.Services<Built>
>;

/**
 * Leaving a payment or hold service out of an assembly has to fail the type
 * check; a service listed here must stay a requirement of its layer.
 */
type OmittableByAssembly = {
  readonly checkout: Omittable<
    ReturnType<typeof makeCheckoutServiceLayer>,
    | PaymentLifecycleRepository
    | QrPaymentRepository
    | AccountingDocumentSnapshots
    | FioPollWake
  >;
  readonly holds: Omittable<
    typeof ReservationHolds.Default,
    OpenSpaceTableMoves | TeamTableHoldClaims
  >;
  readonly holdCleanup: Omittable<
    typeof ReservationHoldCleanupService.Default,
    QrPaymentRepository
  >;
  readonly retryHolds: Omittable<
    typeof PaymentRetryHoldService.Default,
    OpenSpaceTableMoves | TeamTableHoldClaims
  >;
  readonly latePaymentRecovery: Omittable<
    typeof LatePaymentRecoveryService.Default,
    OpenSpaceTableMoves | TeamTableHoldClaims
  >;
  readonly tableAssignment: Omittable<
    typeof WorkspaceTableAssignmentService.Default,
    PassDayMoves | CoworkPassesReleaseGate
  >;
  readonly availability: Omittable<
    typeof WorkspaceAvailabilityLive,
    TeamTableInventory
  >;
};

declare const omittable: OmittableByAssembly[keyof OmittableByAssembly];

void (() => {
  const none: never = omittable;
  void none;
});
