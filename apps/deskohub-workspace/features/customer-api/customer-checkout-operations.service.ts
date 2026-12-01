import {
  CustomerCheckoutOperations as BackendCustomerCheckoutOperations,
  customerCheckoutOperationsLayer,
} from "@deskohub/workspace-backend/features/customer-api/customer-checkout-operations.service";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { WorkspaceDatabase } from "@/db/database.service";
import { CheckoutPricingService } from "@/features/checkout/backend/checkout/checkout-pricing.service";
import { CheckoutReferralService } from "@/features/checkout/backend/checkout/checkout-referral.service";
import { localPayableCheckout } from "@/features/checkout/backend/checkout/payable-checkout.service";
import { ReferralService } from "@/features/referrals";
import { ReservationBooking } from "@/features/reservation/backend/reservation-booking.service";

export { CheckoutServicesUnavailable } from "@deskohub/workspace-backend/features/customer-api/customer-checkout-operations.service";

/**
 * The customer API's checkout operations over the site's live services, as
 * the Next app serves them in process.
 */
export class CustomerCheckoutOperations extends BackendCustomerCheckoutOperations {
  static Default = customerCheckoutOperationsLayer({
    reservationBooking: ReservationBooking.Live,
    referrals: ReferralService.Live,
    pricing: CheckoutPricingService.Live,
    checkoutReferral: CheckoutReferralService.Live,
    payableCheckout: localPayableCheckout,
    reservations: WorkspaceReservationRepository.Live,
    database: WorkspaceDatabase.Default,
  });
}
