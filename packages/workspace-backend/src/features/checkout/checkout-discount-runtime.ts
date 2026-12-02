import { getWorkspaceProductKey } from "@deskohub/workspace-domain/features/checkout/product-identity";
import { Caller } from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  ContainerCalendarResources,
  ContainerCheckoutGoogleCalendar,
} from "../../shared/container-calendar";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerAuthentication } from "../account/backend/customer-authentication.service";
import { rpcCustomerAuthentication } from "../account/backend/rpc-customer-authentication";
import { CalendarDiscountProvider } from "../discounts/calendar-discount-provider.service";
import { CustomerDiscountProvider } from "../discounts/customer-discount-provider.service";
import { DiscountService } from "../discounts/discount.service";
import { DiscountDefinitionRepository } from "../discounts/discount-definition.repository";
import {
  DiscountReleaseGateService,
  type DiscountReleaseGates,
} from "../discounts/discount-release-gate.service";
import { PromotionCodeRepository } from "../discounts/promotion-code.repository";
import { PromotionCodeProvider } from "../discounts/promotion-code-provider.service";
import {
  ReferralRelease,
  ReferralService,
} from "../referrals/referral.service";
import { findWorkspaceReservationByIdWithDatabase } from "../reservation/backend/workspace-reservation-lookup";
import { CheckoutPricingService } from "./backend/checkout/checkout-pricing.service";
import { CheckoutReferralService } from "./backend/checkout/checkout-referral.service";
import { DiscountCodeCheckoutContext } from "./backend/checkout/pay-state-discount-code";
import { loadPayStateHoldExpiryWith } from "./backend/checkout/pay-state-hold";
import { checkoutDiscountLabels } from "./checkout-discount-labels";

export const checkoutAccountAuthentication = Layer.effect(
  CustomerAuthentication,
  Effect.gen(function* () {
    const caller = yield* Caller;
    const currentUser = yield* rpcCustomerAuthentication;
    return {
      currentUser: currentUser.pipe(Effect.provideService(Caller, caller)),
    };
  })
);

/** The checkout's referral service, for the customer `authentication` reads. */
const referralServiceFor = <E, R>(
  authentication: Layer.Layer<CustomerAuthentication, E, R>
) =>
  ReferralService.withLabels(checkoutDiscountLabels).pipe(
    Layer.provide(
      CustomerAccountSections.Default.pipe(
        Layer.provide(CustomerAccountLinkRepository.Default)
      )
    ),
    Layer.provide(CustomerAccountLinkRepository.Default),
    Layer.provide(authentication)
  );

export const checkoutReferralService = referralServiceFor(
  checkoutAccountAuthentication
);

const discountProviders = Layer.mergeAll(
  CalendarDiscountProvider.Default,
  CustomerDiscountProvider.withLabels(checkoutDiscountLabels.customer),
  PromotionCodeProvider.withLabels(
    checkoutDiscountLabels.voucher,
    getWorkspaceProductKey
  )
).pipe(
  Layer.provide(
    Layer.mergeAll(
      ContainerCalendarResources,
      ContainerCheckoutGoogleCalendar,
      ContainerDotypos,
      DiscountDefinitionRepository.Default,
      PromotionCodeRepository.Default
    )
  )
);

const discountCodeCheckoutContext = Layer.effect(
  DiscountCodeCheckoutContext,
  Effect.map(WorkspaceDatabase, ({ db }) => ({
    rememberReferral: () => Effect.void,
    loadPayStateHoldExpiry: (state) =>
      loadPayStateHoldExpiryWith(state, (orderId) =>
        findWorkspaceReservationByIdWithDatabase(orderId, db)
      ),
  }))
);

/** The discounts a checkout prices with, behind these release gates. */
export const checkoutDiscountService = (release: DiscountReleaseGates) =>
  DiscountService.withReadAdapters().pipe(
    Layer.provide(
      Layer.merge(
        discountProviders,
        DiscountReleaseGateService.fromDecisions(release)
      )
    )
  );

/**
 * The checkout's pricing and referrals behind `release`, for the customer
 * `authentication` reads, such as a customer API request's session.
 */
export const checkoutDiscountRuntimeFor = <E, R>(
  release: DiscountReleaseGates & { readonly referrals: boolean },
  authentication: Layer.Layer<CustomerAuthentication, E, R>
) =>
  CheckoutReferralService.Default.pipe(
    Layer.provideMerge(
      CheckoutPricingService.Default.pipe(
        Layer.provide(checkoutDiscountService(release))
      )
    ),
    Layer.provideMerge(
      referralServiceFor(authentication).pipe(
        Layer.provide(
          Layer.succeed(ReferralRelease, Effect.succeed(release.referrals))
        ),
        Layer.provide(ContainerDotypos)
      )
    ),
    Layer.merge(discountCodeCheckoutContext)
  );

/** The checkout's pricing and referrals behind `release`, for the RPC caller. */
export const checkoutDiscountRuntime = (
  release: DiscountReleaseGates & { readonly referrals: boolean }
) => checkoutDiscountRuntimeFor(release, checkoutAccountAuthentication);
