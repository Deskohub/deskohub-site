import type { CustomerProfile } from "@deskohub/workspace-customer-api";
import {
  type ReservationBillingSelection,
  reservationBillingSelectionSchema,
} from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection";
import { Option, Schema } from "effect";

/** Keep the invoice instruction, but take the next buyer from current billing
 * details. Incomplete details must never silently downgrade a business invoice. */
export const renewalBilling = (
  previous: ReservationBillingSelection,
  current: CustomerProfile["billing"]
) => {
  if (previous.invoice === "none") return previous;
  if (!current || current.kind !== previous.purpose) return undefined;
  const address = {
    line1: current.addressLine1,
    ...(current.addressLine2 && { line2: current.addressLine2 }),
    city: current.city,
    postalCode: current.zip,
    country: current.country,
  };
  const input =
    previous.purpose === "business"
      ? {
          purpose: "business",
          invoice: "required",
          buyer: {
            kind: "business",
            legalName: current.companyName,
            companyId: current.companyId,
            ...(current.vatId && { vatId: current.vatId }),
            address,
          },
        }
      : { purpose: "personal", invoice: "requested", address };
  return Schema.decodeUnknownOption(reservationBillingSelectionSchema)(
    input
  ).pipe(Option.getOrUndefined);
};
