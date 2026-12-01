import { type DotyposReservationId, DotyposService } from "@deskohub/dotypos";
import {
  type EmailDeliveryId,
  isConsoleEmailDeliveryId,
} from "@deskohub/email";
import {
  reservationLogFields,
  type WorkspaceReservation,
  WorkspaceReservationRepository,
  type WorkspaceReservationStateError,
} from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Context, Data, Effect, Layer, Match, Predicate } from "effect";
import { ReservationFulfillment as Fulfillment } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/reservation-fulfillment.service";
import { WorkspaceReservationEmailService } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/workspace-reservation-email.service";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  CustomerEmailLocaleService,
  ReservationAuthorDirectory,
} from "@/features/account";
import { ReservationInvoiceService } from "@/features/accounting/backend/reservation-invoice.service";
import { WorkspaceCheckoutAccessCodeService } from "@/features/checkout/backend/reservation/access-code.service";
import { SeatingMapReleaseGate } from "@/features/reservation/backend/seating-map-release-gate";
import {
  type WorkspaceReservationDetails,
  WorkspaceReservationService,
} from "@/features/reservation/backend/workspace-reservation.service";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { WorkspaceReservationRepository } from "@/features/reservation/backend/workspace-reservation.repository";
import { WorkspaceReservationService } from "@/features/reservation/backend/workspace-reservation.service";
import { ReservationInvitations } from "@/features/reservation-invitees/backend/reservation-invitations.service";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { WorkspaceEmailLayer } from "@/shared/backend/config/email.config";
import { CheckoutAnalytics } from "../analytics/checkout-analytics.service";
import { FulfillmentLedger } from "./fulfillment-ledger.repository";
import { WorkspaceCheckoutNetworkDetailsService } from "./network-details.service";

export {
  type IReservationFulfillment,
  PAID_FULFILLMENT_PROCESSING_RETRY_AFTER_MS,
  type ReservationAccessDeliveryReport,
  type ReservationDeliveryOutcome,
  ReservationDeliveryReportError,
  WorkspacePaidFulfillmentError,
} from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/reservation-fulfillment.service";

export class ReservationFulfillment extends Fulfillment {
  static Live = this.Default.pipe(
    Layer.provide(
      Layer.provideMerge(
        WorkspaceReservationEmailService.Default,
        Layer.provideMerge(
          ReservationInvitations.Live,
          Layer.provideMerge(
            Layer.provideMerge(
              WorkspaceEmailLayer,
              WorkspaceCheckoutNetworkDetailsService.Default
            ),
            CustomerEmailLocaleService.Live
          )
        )
      )
    ),
    Layer.provide(CheckoutAnalytics.Live),
    Layer.provide(ReservationInvoiceService.Live),
    Layer.provide(WorkspaceReservationService.Default),
    Layer.provide(WorkspaceCheckoutAccessCodeService.Live),
    Layer.provide(WorkspaceReservationRepository.Default),
    Layer.provide(FulfillmentLedger.Default),
    Layer.provide(ReservationAuthorDirectory.Default),
    Layer.provide(WorkspaceDatabase.Default),
    Layer.provide(WorkspaceDotyposLayer),
    Layer.provide(SeatingMapReleaseGate.Live)
  );
}
