import { Effect, Layer } from "effect";
import {
  ContainerCalendarResources,
  ContainerGoogleCalendar,
} from "../../shared/container-calendar";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountContactService } from "../account/backend/customer-account-contact.service";
import { CustomerProfileService } from "../account/backend/customer-profile.service";
import { PayableCheckout } from "../checkout/backend/checkout/payable-checkout.service";
import { PaymentReturnDestination } from "../checkout/backend/checkout/payment-return-destination";
import { LatePaymentVerificationService } from "../checkout/backend/payment/late-payment-verification.service";
import { PaymentSessions } from "../checkout/backend/payment/payment-session";
import { ProviderPaymentFinalizationService } from "../checkout/backend/payment/provider-payment-finalization.service";
import { LegalEvidenceEventRepository } from "../checkout/backend/repositories/legal-evidence-event.repository";
import {
  getCheckoutUrls,
  type PaymentChannel,
  paymentFinalizationRuntime,
  paymentRecords,
} from "../checkout/checkout-payment-runtime";
import { GoogleCalendarWorkspaceLimitationsService } from "../reservation/backend/google-calendar-workspace-limitations.service";

const calendarLimitations =
  GoogleCalendarWorkspaceLimitationsService.Default.pipe(
    Layer.provide(
      Layer.merge(ContainerCalendarResources, ContainerGoogleCalendar)
    )
  );

/** Starts a payment and names the page the buyer returns to. */
const paymentPages = Layer.unwrap(
  Effect.map(getCheckoutUrls, ({ paymentSession, urls }) =>
    Layer.merge(
      Layer.succeed(PaymentSessions, { start: paymentSession }),
      Layer.succeed(PaymentReturnDestination, {
        passPurchase: ({ target, orderId }) =>
          Effect.succeed(urls.passPurchaseReturnDestination(target, orderId)),
      })
    )
  )
);

/**
 * What a pass checkout step runs with on any surface. A surface passes its
 * payment channel, with how it delivers a paid pass, and what it knows about
 * the sale: the signed-in buyer, the released offers with the documents
 * shown, and the prices.
 */
export const passCheckoutServices = <
  AE,
  AR,
  PE,
  PR,
  Buyer,
  BE,
  BR,
  Offer,
  OE,
  OR,
  Pricing,
  DE,
  DR,
  HR,
>(input: {
  readonly channel: PaymentChannel<AE, AR, PE, PR, HR> &
    Required<Pick<PaymentChannel<AE, AR, PE, PR, HR>, "passPurchase">>;
  readonly buyer: Layer.Layer<Buyer, BE, BR>;
  readonly offer: Layer.Layer<Offer, OE, OR>;
  readonly pricing: Layer.Layer<Pricing, DE, DR>;
}) =>
  Layer.unwrap(
    Effect.map(paymentFinalizationRuntime(input.channel), (payments) =>
      Layer.mergeAll(
        LatePaymentVerificationService.Default,
        ProviderPaymentFinalizationService.Default,
        CustomerAccountContactService.Default
      ).pipe(
        Layer.provideMerge(payments.layer),
        Layer.provideMerge(
          Layer.mergeAll(
            CurrentCustomerAccount.Default,
            CustomerProfileService.Default
          )
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            PayableCheckout.Default,
            LegalEvidenceEventRepository.Default,
            input.pricing
          )
        ),
        Layer.provideMerge(
          Layer.mergeAll(calendarLimitations, paymentPages, input.offer)
        ),
        Layer.provideMerge(paymentRecords),
        Layer.provideMerge(SealedStateKeys.Default),
        Layer.provideMerge(input.buyer)
      )
    )
  );
