import {
  CustomerBookingCatalogLayers as BookingCatalogLayers,
  type CustomerBookingCatalogLayerSet,
} from "@deskohub/workspace-backend/features/customer-api/customer-booking-request-layers";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CheckoutPricingService } from "@/features/checkout/backend/checkout/checkout-pricing.service";
import { PublishedPaymentDocumentsLive } from "@/features/legal/published-payment-documents.server";
import { MeetingRoomReleaseGateForRun } from "@/features/meeting-room/backend/meeting-room-release-gate-run";
import { OfficeReleaseGateForRun } from "@/features/office/backend/office-release-gate-run";
import { CoworkPassesReleaseGateForRun } from "@/features/passes/backend/cowork-passes-release-gate";
import { ReferralReleaseGateForRun } from "@/features/referrals/referral-release-gate-run";
import { SharedAvailabilityInventoryLive } from "@/features/reservation/backend/availability-inventory-cache.server";
import { OvernightStayReleaseGateForRun } from "@/features/reservation/backend/overnight-stay-release-gate-run";
import {
  hostWorkspaceAvailabilityLoads,
  WorkspaceAvailabilityLoaderLive,
} from "@/features/reservation/backend/workspace-availability-loader";
import { TeamTableReleaseGateForRun } from "@/features/team-table/backend/team-table-release-gate-run";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";

const liveCatalogLayers: CustomerBookingCatalogLayerSet = {
  /** Anonymous pricing: the catalog prices and any public sale. */
  pricing: CheckoutPricingService.Live,
  /**
   * The shared advisory snapshots of tables and reservations, which give the
   * office its seat maximum.
   */
  inventory: SharedAvailabilityInventoryLive,
  /** Availability and the replacement hold it may ignore. */
  availability: WorkspaceAvailabilityLoaderLive,
  /** Availability reads, over the backend transport the site reads through. */
  availabilityLoads: hostWorkspaceAvailabilityLoads,
  /** Seals the quote a checkout starts from. */
  sealedStateKeys: SealedStateKeys.Default,
  /** The holder and their pass are read only on a funded quote. */
  entryPackQuote: Layer.mergeAll(
    CoworkPassesReleaseGateForRun,
    CurrentCustomerAccount.ForProvidedAuthentication,
    WorkspaceDatabase.Default
  ),
  teamTableRelease: TeamTableReleaseGateForRun,
  paymentDocuments: PublishedPaymentDocumentsLive,
  /**
   * The release gates, each decided once per build, so an endpoint that
   * reads one builds it per request.
   */
  releases: {
    meetingRoom: MeetingRoomReleaseGateForRun,
    office: OfficeReleaseGateForRun,
    overnightStay: OvernightStayReleaseGateForRun,
    referral: ReferralReleaseGateForRun,
  },
};

export type { CustomerBookingCatalogLayerSet };

/** The booking catalog Layers over the site's live services. */
export class CustomerBookingCatalogLayers extends BookingCatalogLayers {
  static Live = Layer.succeed(this, liveCatalogLayers);
}
