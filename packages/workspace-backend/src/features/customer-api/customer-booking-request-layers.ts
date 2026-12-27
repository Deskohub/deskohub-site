import type { Layer } from "effect";
import { Context } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import type { HostServiceFailure } from "../../shared/host-service-failure";
import type { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import type { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import type { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import type { CheckoutService } from "../checkout/backend/checkout/checkout.service";
import type { CheckoutPricingService } from "../checkout/backend/checkout/checkout-pricing.service";
import type { PayableCheckout } from "../checkout/backend/checkout/payable-checkout.service";
import type { PaymentSubmitDocuments } from "../checkout/backend/checkout/payment-submit-documents";
import type { MeetingRoomReleaseGate } from "../meeting-room/backend/meeting-room-release-gate";
import type { OfficeReleaseGate } from "../office/backend/office-release-gate";
import type { CoworkPassesReleaseGate } from "../passes/backend/cowork-passes-release-gate";
import type { ReferralReleaseGate } from "../referrals/referral-release-gate";
import type { AdvisoryAvailabilityInventory } from "../reservation/backend/availability-inventory";
import type { OvernightStayReleaseGate } from "../reservation/backend/overnight-stay-release-gate";
import type { WorkspaceAvailabilityService } from "../reservation/backend/workspace-availability.service";
import type { WorkspaceAvailabilityLoads } from "../reservation/backend/workspace-availability-loads";
import type { TeamTableReleaseGate } from "../team-table/backend/team-table-release-gate";
import type { CustomerCheckoutOperations } from "./customer-checkout-operations.service";
import type { CustomerReferralUpdates } from "./customer-referral-updates";

/**
 * A host's Layer for one service a request builds. It fails to build only as
 * an error the request answers as unavailable.
 */
type RequestLayer<Service, Requirements = never> = Layer.Layer<
  Service,
  HostServiceFailure,
  Requirements
>;

/** The Layers the booking catalog's endpoints build their reads from. */
export interface CustomerBookingCatalogLayerSet {
  /** Anonymous pricing: the catalog prices and any public sale. */
  readonly pricing: RequestLayer<CheckoutPricingService, ReferralReleaseGate>;
  /**
   * The shared advisory snapshots of tables and reservations, which give the
   * office its seat maximum.
   */
  readonly inventory: Layer.Layer<AdvisoryAvailabilityInventory>;
  /** Availability and the replacement hold it may ignore. */
  readonly availability: RequestLayer<
    WorkspaceAvailabilityService | PayableCheckout | SealedStateKeys
  >;
  /** The availability reads, over the host's transport. */
  readonly availabilityLoads: WorkspaceAvailabilityLoads;
  /** Seals the quote a checkout starts from. */
  readonly sealedStateKeys: RequestLayer<SealedStateKeys>;
  /** The holder and their pass are read only on a funded quote. */
  readonly entryPackQuote: RequestLayer<
    CoworkPassesReleaseGate | CurrentCustomerAccount | WorkspaceDatabase,
    CustomerAuthentication
  >;
  readonly teamTableRelease: Layer.Layer<TeamTableReleaseGate>;
  /** The documents a payment accepts, at the versions in force. */
  readonly paymentDocuments: Layer.Layer<PaymentSubmitDocuments>;
  /**
   * The release gates, each decided once per build, so an endpoint that
   * reads one builds it per request.
   */
  readonly releases: {
    readonly meetingRoom: Layer.Layer<MeetingRoomReleaseGate>;
    readonly office: Layer.Layer<OfficeReleaseGate>;
    readonly overnightStay: Layer.Layer<OvernightStayReleaseGate>;
    readonly referral: Layer.Layer<ReferralReleaseGate>;
  };
}

/**
 * The booking catalog Layers each customer API request builds its read from,
 * inside the request's Workspace request context, so a Layer that can't be
 * built fails only the requests that use it, as unavailable. A read that
 * carries a release gate, directly or under pricing's discounts, builds them
 * inside its own handler, so the gate decides once for its request alone.
 */
export class CustomerBookingCatalogLayers extends Context.Service<
  CustomerBookingCatalogLayers,
  CustomerBookingCatalogLayerSet
>()("@deskohub-workspace/customer-api/CustomerBookingCatalogLayers") {}

/** The services a checkout request decides once and shares. */
type CheckoutRequestServices =
  | CustomerAuthentication
  | CustomerReferralUpdates
  | ReferralReleaseGate
  | OfficeReleaseGate
  | OvernightStayReleaseGate
  | TeamTableReleaseGate;

/** The Layers the booking checkout's endpoints build their operations from. */
export interface CustomerBookingCheckoutLayerSet {
  /**
   * Holds, discount codes, price acceptance and the author check, built
   * over the request's release gates and referral updates.
   */
  readonly operations: Layer.Layer<
    CustomerCheckoutOperations,
    never,
    CheckoutRequestServices
  >;
  /** Submits a checkout for payment. */
  readonly checkout: RequestLayer<
    CheckoutService,
    ReferralReleaseGate | CustomerAuthentication
  >;
  /**
   * The shared advisory snapshots that give an office selection its seat
   * maximum, as the quote read them.
   */
  readonly inventory: Layer.Layer<AdvisoryAvailabilityInventory>;
  readonly passes: Layer.Layer<CoworkPassesReleaseGate>;
  /** The release gates, each decided once per request. */
  readonly releases: {
    readonly office: Layer.Layer<OfficeReleaseGate>;
    readonly overnightStay: Layer.Layer<OvernightStayReleaseGate>;
    readonly referral: Layer.Layer<ReferralReleaseGate>;
  };
}

/**
 * The booking checkout Layers each customer API request builds its
 * operation from, inside the request's Workspace request context, so a
 * release gate decides once per request and a Layer that can't be built
 * fails only the requests that use it, as unavailable.
 */
export class CustomerBookingCheckoutLayers extends Context.Service<
  CustomerBookingCheckoutLayers,
  CustomerBookingCheckoutLayerSet
>()("@deskohub-workspace/customer-api/CustomerBookingCheckoutLayers") {}
