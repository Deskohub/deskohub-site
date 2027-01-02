import { Context, Data, Effect, Layer } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import { QueuePublisher } from "../../shared/backend/queue/queue-publisher";
import type { HostServiceFailure } from "../../shared/host-service-failure";
import {
  canRecoverFrom,
  failuresAsDefects,
} from "../../shared/recoverable-cause";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountContactService } from "../account/backend/customer-account-contact.service";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import type { CheckoutPricingService } from "../checkout/backend/checkout/checkout-pricing.service";
import type { CheckoutReferralService } from "../checkout/backend/checkout/checkout-referral.service";
import { findCheckoutReservationPeople } from "../checkout/backend/checkout/checkout-reservation-people";
import { requirePayStateAuthor } from "../checkout/backend/checkout/pay-state-author";
import { clearDiscountCodeFromPayState } from "../checkout/backend/checkout/pay-state-discount-code";
import { openPayStateWithHoldExpiry } from "../checkout/backend/checkout/pay-state-hold";
import { acceptPayStatePriceChange } from "../checkout/backend/checkout/pay-state-price-acceptance";
import type { PayableCheckout } from "../checkout/backend/checkout/payable-checkout.service";
import { applyDiscountCodeToPayState } from "../checkout/backend/checkout/remembered-discount-code-change";
import { OfficeReleaseGate } from "../office/backend/office-release-gate";
import type { ReferralService } from "../referrals/referral.service";
import { ReferralReleaseGate } from "../referrals/referral-release-gate";
import { RememberedReferral } from "../referrals/remembered-referral.service";
import { OvernightStayReleaseGate } from "../reservation/backend/overnight-stay-release-gate";
import {
  prepareWorkspacePayState,
  type ReservationBooking,
} from "../reservation/backend/reservation-booking.service";
import type { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { ReservationInvitees } from "../reservation-invitees/backend/reservation-invitees.service";
import { TeamTableReleaseGate } from "../team-table/backend/team-table-release-gate";
import { CustomerReferralUpdates } from "./customer-referral-updates";

/** An operation's Effect without its requirements, which the service provides. */
type Provided<
  Operation extends (
    ...args: never[]
  ) => Effect.Effect<unknown, unknown, unknown>,
> = (
  ...args: Parameters<Operation>
) => Effect.Effect<
  Effect.Success<ReturnType<Operation>>,
  Effect.Error<ReturnType<Operation>> | CheckoutServicesUnavailable
>;

/**
 * The live services an operation needs couldn't be built, such as a missing
 * configuration. `cause` keeps the build failure.
 */
export class CheckoutServicesUnavailable extends Data.TaggedError(
  "CheckoutServicesUnavailable"
)<{ readonly cause: unknown }> {
  /**
   * `layer`, failing to build as unavailable, defects included; interruption
   * and Next.js control flow propagate.
   */
  static whenUnbuilt = <A, E, R>(
    layer: Layer.Layer<A, E, R>
  ): Layer.Layer<A, CheckoutServicesUnavailable, R> =>
    Layer.catchCause(layer, (cause) =>
      Layer.unwrap(
        Effect.flatMap(canRecoverFrom(cause), (recoverable) =>
          recoverable
            ? Effect.fail(new CheckoutServicesUnavailable({ cause }))
            : Effect.failCause(failuresAsDefects(cause))
        )
      )
    );
}

interface ICustomerCheckoutOperations {
  /** `prepareWorkspacePayState`, booked under the request's session. */
  readonly preparePayState: Provided<typeof prepareWorkspacePayState>;
  /** `applyDiscountCodeToPayState`, without bot protection. */
  readonly applyDiscountCode: Provided<typeof applyDiscountCodeToPayState>;
  /** `clearDiscountCodeFromPayState`, without bot protection. */
  readonly clearDiscountCode: Provided<typeof clearDiscountCodeFromPayState>;
  /**
   * `acceptPayStatePriceChange`: the sealing keys, and the reservation for a
   * state signed without its hold deadline.
   */
  readonly acceptPriceChange: Provided<typeof acceptPayStatePriceChange>;
  /** `requirePayStateAuthor`: the checkout's order was booked by the account. */
  readonly requireAuthor: Provided<typeof requirePayStateAuthor>;
  /** Opens a checkout state token the server issued, with its hold deadline. */
  readonly readPayState: Provided<typeof openPayStateWithHoldExpiry>;
  /** `findCheckoutReservationPeople`: who is coming to an office checkout. */
  readonly findReservationPeople: Provided<
    typeof findCheckoutReservationPeople
  >;
  /**
   * `RememberedReferral.forgetIfSettled`: records that the client's code is
   * used once the booker's referral settles.
   */
  readonly forgetReferralIfSettled: Provided<
    RememberedReferral["Service"]["forgetIfSettled"]
  >;
}

/**
 * The shared checkout operations the customer HTTP API's booking checkout
 * calls, with the services the site's actions book through, except bot
 * protection: a native client can't run the browser challenge, and the
 * session, origin check and request budgets stand in for it. Each operation
 * builds its own services when it runs, so accepting a price builds only the
 * sealing keys and the reservation store, and a service that can't be built
 * fails only the operations that use it.
 */
export class CustomerCheckoutOperations extends Context.Service<
  CustomerCheckoutOperations,
  ICustomerCheckoutOperations
>()("@deskohub-workspace/customer-api/CustomerCheckoutOperations") {}

type RequestReleases =
  | ReferralReleaseGate
  | OfficeReleaseGate
  | OvernightStayReleaseGate
  | TeamTableReleaseGate;

/**
 * Account services for the request's authenticated customer. When omitted,
 * `customerCheckoutOperationsLayer` uses the standard
 * `ForProvidedAuthentication` live layers.
 */
export interface CustomerCheckoutHostAccountLayers {
  readonly sections: Layer.Layer<
    CustomerAccountSections,
    HostServiceFailure,
    CustomerAuthentication
  >;
  readonly currentAccount: Layer.Layer<
    CurrentCustomerAccount,
    HostServiceFailure,
    CustomerAuthentication
  >;
  readonly contact: Layer.Layer<
    CustomerAccountContactService,
    HostServiceFailure,
    CustomerAuthentication
  >;
}

/**
 * The live services a host books checkouts through. A service a request
 * decides, such as a release gate, the database or the queue publisher, is
 * provided to it per request.
 */
export interface CustomerCheckoutHostLayers {
  readonly reservationBooking: Layer.Layer<
    ReservationBooking,
    HostServiceFailure,
    RequestReleases | WorkspaceDatabase | QueuePublisher
  >;
  readonly referrals: Layer.Layer<
    ReferralService,
    HostServiceFailure,
    ReferralReleaseGate
  >;
  readonly pricing: Layer.Layer<
    CheckoutPricingService,
    HostServiceFailure,
    ReferralReleaseGate
  >;
  readonly checkoutReferral: Layer.Layer<
    CheckoutReferralService,
    HostServiceFailure,
    ReferralReleaseGate
  >;
  readonly payableCheckout: Layer.Layer<
    PayableCheckout,
    HostServiceFailure,
    ReferralReleaseGate
  >;
  readonly reservations: Layer.Layer<
    WorkspaceReservationRepository,
    HostServiceFailure
  >;
  readonly database: Layer.Layer<WorkspaceDatabase>;
  readonly account?: CustomerCheckoutHostAccountLayers;
}

/**
 * The checkout operations over a host's live services. Closes over the
 * request's authentication, release gates and referral updates, so the
 * operations read the session the handler reads, and share one decision per
 * gate and one record of the client's referral code with it.
 */
export const customerCheckoutOperationsLayer = (
  host: CustomerCheckoutHostLayers
) =>
  Layer.effect(
    CustomerCheckoutOperations,
    Effect.gen(function* () {
      // The authentication the session middleware read the request through.
      const authentication = Layer.succeed(
        CustomerAuthentication,
        yield* CustomerAuthentication
      );
      /** Where a submitted hold schedules its cleanup. */
      const queuePublisher = Layer.succeed(
        QueuePublisher,
        yield* QueuePublisher
      );
      const account = host.account ?? {
        sections: CustomerAccountSections.ForProvidedAuthentication,
        currentAccount: CurrentCustomerAccount.ForProvidedAuthentication,
        contact: CustomerAccountContactService.ForProvidedAuthentication,
      };
      const currentAccount = account.currentAccount.pipe(
        Layer.provide(authentication)
      );
      const releases = {
        referral: Layer.succeed(
          ReferralReleaseGate,
          yield* ReferralReleaseGate
        ),
        office: Layer.succeed(OfficeReleaseGate, yield* OfficeReleaseGate),
        overnightStay: Layer.succeed(
          OvernightStayReleaseGate,
          yield* OvernightStayReleaseGate
        ),
        teamTable: Layer.succeed(
          TeamTableReleaseGate,
          yield* TeamTableReleaseGate
        ),
      };
      const { remembered } = yield* CustomerReferralUpdates;

      /** The site's preparation services, minus the browser's cookies. */
      const preparation = remembered.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            host.reservationBooking,
            host.referrals,
            Layer.mergeAll(
              account.sections,
              account.currentAccount,
              account.contact
            ).pipe(Layer.provide(authentication))
          )
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            releases.referral,
            releases.office,
            releases.overnightStay,
            releases.teamTable
          )
        ),
        Layer.provide(host.database),
        Layer.provide(queuePublisher)
      );

      /** The site's discount code services, minus bot protection. */
      const discountCode = remembered.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            host.pricing,
            host.payableCheckout,
            host.reservations,
            host.referrals,
            host.checkoutReferral,
            currentAccount,
            SealedStateKeys.Default
          )
        ),
        Layer.provideMerge(releases.referral)
      );

      /** What removing an entered code reprices and signs with. */
      const discountCodeRemoval = Layer.mergeAll(
        host.pricing,
        host.payableCheckout,
        host.reservations,
        SealedStateKeys.Default
      ).pipe(Layer.provideMerge(releases.referral));

      /** What settling the client's referral code reads. */
      const referralSettlement = remembered.pipe(
        Layer.provide(
          Layer.mergeAll(host.referrals, currentAccount).pipe(
            Layer.provideMerge(releases.referral)
          )
        )
      );

      /** Sealing keys and the reservations Pay states are signed for. */
      const payStates = Layer.mergeAll(
        SealedStateKeys.Default,
        host.reservations
      );

      return CustomerCheckoutOperations.of({
        preparePayState: (input) =>
          prepareWorkspacePayState(input).pipe(
            Effect.provide(CheckoutServicesUnavailable.whenUnbuilt(preparation))
          ),
        applyDiscountCode: (input) =>
          applyDiscountCodeToPayState(input).pipe(
            Effect.provide(
              CheckoutServicesUnavailable.whenUnbuilt(discountCode)
            )
          ),
        clearDiscountCode: (input) =>
          clearDiscountCodeFromPayState(input).pipe(
            Effect.provide(
              CheckoutServicesUnavailable.whenUnbuilt(discountCodeRemoval)
            )
          ),
        acceptPriceChange: (input) =>
          acceptPayStatePriceChange(input).pipe(
            Effect.provide(CheckoutServicesUnavailable.whenUnbuilt(payStates))
          ),
        requireAuthor: (input) =>
          requirePayStateAuthor(input).pipe(
            Effect.provide(CheckoutServicesUnavailable.whenUnbuilt(payStates))
          ),
        readPayState: (token) =>
          openPayStateWithHoldExpiry(token).pipe(
            Effect.provide(CheckoutServicesUnavailable.whenUnbuilt(payStates))
          ),
        findReservationPeople: (orderId) =>
          findCheckoutReservationPeople(orderId).pipe(
            Effect.provide(
              CheckoutServicesUnavailable.whenUnbuilt(
                Layer.mergeAll(
                  host.reservations,
                  ReservationInvitees.LiveOverDatabase
                ).pipe(Layer.provide(host.database))
              )
            )
          ),
        forgetReferralIfSettled: (booker) =>
          RememberedReferral.pipe(
            Effect.flatMap((referral) => referral.forgetIfSettled(booker)),
            Effect.provide(
              CheckoutServicesUnavailable.whenUnbuilt(referralSettlement)
            )
          ),
      });
    })
  );
