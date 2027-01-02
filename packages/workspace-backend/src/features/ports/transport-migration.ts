import type { WorkspaceAdminCliOperationReference } from "@deskohub/workspace-admin-api";
import type {
  CustomerAuthApi,
  WorkspaceCustomerApiWithTeamTable,
} from "@deskohub/workspace-customer-api";
import type { WorkspaceAdapter } from "@deskohub/workspace-ports";
import type { WorkspaceRpcs } from "@deskohub/workspace-rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import type { AccountJourneys } from "./account";
import type { BookingJourneys } from "./booking";
import type { StaffJourneys } from "./staff";

type Routes<Groups> = {
  [Group in keyof Groups & string]: Groups[Group] extends {
    readonly endpoints: infer Endpoints;
  }
    ? `${Group}.${keyof Endpoints & string}`
    : never;
}[keyof Groups & string];

type InboundOperation =
  | RpcGroup.Rpcs<typeof WorkspaceRpcs>["_tag"]
  | Routes<typeof WorkspaceCustomerApiWithTeamTable.groups>
  | Routes<typeof CustomerAuthApi.groups>
  | WorkspaceAdminCliOperationReference;

type Operations = WorkspaceAdapter<unknown>;
type Journey = {
  [Audience in keyof Operations]: {
    [Capability in keyof Operations[Audience] &
      string]: `${Audience}.${Capability}.${keyof Operations[Audience][Capability] & string}`;
  }[keyof Operations[Audience] & string];
}[keyof Operations];

/**
 * An application use case can have several transports, or none (e.g. a
 * local server action). A new route needs a destination in the shared
 * contract. Only machine operations belong outside the interactive ports.
 */
type Bind<
  Bindings extends {
    [Key in keyof Bindings]: Key extends Journey ? InboundOperation : never;
  },
> = Bindings;
type Migrated = Bind<
  AccountJourneys &
    BookingJourneys &
    StaffJourneys & {
      "public.resources.privacy": "Legal.resolveSilentAnalyticsGrant";
      "public.resources.contact": "Contact.submit";
      "public.resources.gallery": "Gallery.images";
      "public.resources.faq": "ReservationAvailability.faqOccupancy";
      "public.resources.android":
        | "Mobile.androidRelease"
        | "Mobile.androidReleaseVersions"
        | "Mobile.latestAndroidRelease";
      "customer.passes.offers": "passes.listPassOffers";
      "customer.passes.startDates":
        | "Passes.unlimitedStartDates"
        | "passes.getUnlimitedStartDates";
      "customer.passes.buyPack":
        | "PassesCheckout.beginEntryPack"
        | "passes.beginPassPurchase";
      "customer.passes.buyUnlimited": "PassesCheckout.beginUnlimited";
      "customer.passes.claimGift":
        | "Passes.entryPackGiftSignIn"
        | "Passes.resolveEntryPackGiftInvitation";
      "customer.passes.resendGift":
        | "Passes.resendEntryPackInvitation"
        | "passes.resendPassInvitation";
      "customer.passes.reviewPrice":
        | "PassesCheckout.reprice"
        | "passes.updatePassPurchasePrice";
      "customer.passes.pay": "PassesCheckout.pay" | "passes.submitPassPurchase";
      "customer.passes.status":
        | "PassesCheckout.readPage"
        | "PassesCheckout.refreshPurchaseStatus"
        | "passes.getPassPurchaseStatus";
      "customer.passes.holdings":
        | "Passes.accountEntryPacks"
        | "passes.listPasses";
      "customer.passes.redeem":
        | "passes.getPassBookingOptions"
        | "Passes.coworkBookingPasses";
      "customer.passes.funding": "passes.getReservationPassFunding";
      "customer.passes.access":
        | "ReservationAccess.unlimitedState"
        | "passes.getUnlimitedAccess";
      "public.discovery.offerings": "booking.listOfferings";
      "public.discovery.availability":
        | "booking.getAvailability"
        | "ReservationAvailability.query"
        | "ReservationAvailability.activeReservations";
      "public.discovery.quote":
        | "booking.getQuote"
        | "ReservationPricing.advertisement";
      // Subscription enrollment shares the Unlimited purchase transport above.
      "customer.subscriptions.status":
        | "Passes.accountUnlimitedPasses"
        | "passes.getUnlimitedAutoRenewals";
      "customer.subscriptions.cancelRenewal":
        | "Passes.cancelUnlimitedAutoRenewal"
        | "passes.cancelUnlimitedAutoRenewal";
      "customer.subscriptions.changeCard":
        | "SavedCards.startReplacement"
        | "SavedCards.verifyReplacement";
      "customer.booking.choosePaymentMethod": "SavedCards.checkoutCards";
      "administration.dashboard.overview":
        | "AdminReservations.getOverview"
        | "administration.getOverview";
    }
>;

// These operations run automatically, in the mock provider or between services.
type Infrastructure =
  | "Checkout.authorizeMockPayment"
  | "Checkout.decideMockPayment"
  | `AnalyticsWarehouse.${"dotyposCustomers"}`
  | `Capabilities.${"exchange"}`
  | `Checkout.${"processMockPaymentWebhook" | "processNexiWebhook"}`
  | `EdgeGateway.${"forward" | "forwardStream"}`
  | `EmailWebhooks.${"receivePostHog" | "receiveResend"}`
  | `Mobile.${"publish" | "manifest"}`;

type Classified = Infrastructure | Migrated[keyof Migrated];
type RequireEmpty<Missing extends never> = Missing;

/** Adding, removing or double-counting an operation is a compilation error. */
export type UnclassifiedOperation = RequireEmpty<
  Exclude<InboundOperation, Classified>
>;
export type RetiredOperation = RequireEmpty<
  Exclude<Classified, InboundOperation>
>;
type MultipleJourneys = {
  [Key in keyof Migrated]: Extract<
    Migrated[Key],
    Migrated[Exclude<keyof Migrated, Key>]
  >;
}[keyof Migrated];
export type DuplicateOperation = RequireEmpty<
  Extract<Infrastructure, Migrated[keyof Migrated]> | MultipleJourneys
>;

/**
 * Browser-local actions, authentication ceremonies and variants of an existing
 * transport have no dedicated route. Keep them explicit so removing a key
 * from the shared action definitions cannot silently retire a customer journey.
 */
type LocalOrShared =
  | "customer.billing.update"
  | "customer.security.addPasskey"
  | "customer.invoices.export"
  | "customer.reservations.calendar"
  | "customer.passes.gift"
  | "customer.passes.extend"
  | "customer.subscriptions.start";

export type UnmappedJourney = RequireEmpty<
  Exclude<Journey, keyof Migrated | LocalOrShared>
>;
export type InvalidLocalJourney = RequireEmpty<
  Exclude<LocalOrShared, Exclude<Journey, keyof Migrated>>
>;
