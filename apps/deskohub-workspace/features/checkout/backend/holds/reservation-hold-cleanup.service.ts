import type { DotyposWriteFailure } from "@deskohub/dotypos";
import {
  type ExpectedReservationHold,
  reservationLogFields,
  type WorkspaceReservation,
  WorkspaceReservationRepository,
} from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Context, Data, Effect, Layer, Match, Option, Predicate } from "effect";
import { ReservationHoldCleanupService as HoldCleanup } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import { WorkspaceLockSections } from "@/db/workspace-locks";
import type { PaymentAttemptId } from "@/features/checkout/checkout-identifiers";
import {
  findReservationOrderId,
  type WorkspaceReservationId,
} from "@/features/reservation/persistence-contracts";
import { WorkspaceReservationRepository } from "@/features/reservation/backend/workspace-reservation.repository";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { CheckoutAnalytics } from "../analytics/checkout-analytics.service";
import { ProviderPaymentFinalizationService } from "../payment/provider-payment-finalization.service";
import { livePaymentLifecycleRepository } from "../repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import { UnpaidHoldRelease } from "./unpaid-hold-release.service";

export type { IReservationHoldCleanupService } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup.service";

/** The backend's hold cleanup with Vercel's provider, analytics and Dotypos wiring. */
export class ReservationHoldCleanupService extends HoldCleanup {
  static Live = this.Default.pipe(
    Layer.provide(UnpaidHoldRelease.Default),
    Layer.provide(ProviderPaymentFinalizationService.Live),
    Layer.provide(livePaymentLifecycleRepository),
    Layer.provide(QrPaymentRepository.Default),
    Layer.provide(CheckoutAnalytics.Live),
    Layer.provide(WorkspaceReservationRepository.Default),
    Layer.provide(WorkspaceDatabase.Default),
    Layer.provide(WorkspaceDatabaseAdvisoryLock.Default),
    Layer.provide(WorkspaceDotyposLayer)
  );
}
