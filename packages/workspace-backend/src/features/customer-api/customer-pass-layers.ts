import type { DotyposService } from "@deskohub/dotypos";
import { Context, type Duration, type Effect, type Layer } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import type { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import type { CustomerAccountSections } from "../account/backend/customer-account-sections";
import type { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import type { CoworkPassesReleaseGate } from "../passes/backend/cowork-passes-release-gate";
import type { CoworkUnlimitedAutoRenewalReleaseGate } from "../passes/backend/cowork-unlimited-auto-renewal-release-gate";
import type { CustomerPasses } from "../passes/backend/customer-passes.service";
import type { cancelSessionUnlimitedAutoRenewal } from "../passes/backend/unlimited-auto-renewal-management";
import type { AdvisoryAvailabilityInventory } from "../reservation/backend/availability-inventory";
import type { ReservationAccessService } from "../reservation-access/backend/reservation-access.service";
import type {
  beginCustomerPassPurchase,
  loadCustomerPassPurchaseStatus,
  loadCustomerUnlimitedStartDates,
  submitCustomerPassPurchase,
  updateCustomerPassPurchasePrice,
} from "./customer-pass-purchase-operations";

/** The services every pass request shares, which the handlers merge in. */
type SharedPassServices =
  | CustomerPasses
  | CoworkPassesReleaseGate
  | CurrentCustomerAccount;

/** What an operation needs beyond the shared pass services. */
type OperationServices<
  Operation extends (
    ...input: never[]
  ) => Effect.Effect<unknown, unknown, unknown>,
> = Exclude<Effect.Services<ReturnType<Operation>>, SharedPassServices>;

/**
 * A Layer the pass handlers build per request. Its failures are the
 * provider or configuration errors the handlers answer as unavailable.
 */
type PassLayer<Services, Requirements = never> = Layer.Layer<
  Services,
  Error,
  Requirements
>;

/** A purchase step's services, reading the request's authentication. */
type PurchaseLayer<
  Operation extends (
    ...input: never[]
  ) => Effect.Effect<unknown, unknown, unknown>,
> = PassLayer<OperationServices<Operation>, CustomerAuthentication>;

/**
 * The Layers the customer API's pass handlers build their requests from.
 * The website provides them from its own wiring and the API container from
 * `CustomerPassContainerLayers`.
 */
export type CustomerPassLayerSet = {
  readonly purchases: {
    readonly begin: PurchaseLayer<typeof beginCustomerPassPurchase>;
    readonly availability: PassLayer<
      OperationServices<typeof loadCustomerUnlimitedStartDates>
    >;
    readonly payment: PurchaseLayer<typeof submitCustomerPassPurchase>;
    readonly reprice: PurchaseLayer<typeof updateCustomerPassPurchasePrice>;
    readonly status: PurchaseLayer<typeof loadCustomerPassPurchaseStatus>;
  };
  /** The signed-in account's standing, read through the request's session. */
  readonly currentAccount: PassLayer<
    CurrentCustomerAccount,
    CustomerAuthentication
  >;
  readonly giftInvitation: PassLayer<
    CustomerAccountSections,
    CustomerAuthentication
  >;
  readonly passes: PassLayer<CustomerPasses>;
  readonly release: PassLayer<CoworkPassesReleaseGate>;
  readonly unlimitedAutoRenewalRelease: PassLayer<CoworkUnlimitedAutoRenewalReleaseGate>;
  readonly renewalManagement: PassLayer<
    Exclude<
      OperationServices<typeof cancelSessionUnlimitedAutoRenewal>,
      CustomerAuthentication
    >,
    CustomerAuthentication
  >;
  readonly database: PassLayer<WorkspaceDatabase>;
  readonly inventory: PassLayer<AdvisoryAvailabilityInventory>;
  readonly accessCodes: PassLayer<ReservationAccessService>;
  readonly dotypos: PassLayer<DotyposService>;
  /** How long a pay submit or reprice may take, from the deployment's timeouts. */
  readonly submitDeadline: Effect.Effect<Duration.Duration>;
};

export class CustomerPassLayers extends Context.Service<
  CustomerPassLayers,
  CustomerPassLayerSet
>()("@deskohub-workspace/customer-api/CustomerPassLayers") {}
