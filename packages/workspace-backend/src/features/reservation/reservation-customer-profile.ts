import { parsePhoneNumber } from "@deskohub/phone-number";
import type { CustomerProfileSave } from "@deskohub/workspace-customer-api";
import type { NormalizedReservationOrder } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { Match, Option } from "effect";
import { splitCustomerName } from "../checkout/backend/reservation/dotypos-customer-policy";

const toProfileAddress = (address: {
  readonly line1: string;
  readonly line2?: string;
  readonly city: string;
  readonly postalCode: string;
  readonly country: string;
}) => ({
  addressLine1: address.line1,
  ...(address.line2 && { addressLine2: address.line2 }),
  city: address.city,
  zip: address.postalCode,
  country: address.country,
});

/**
 * The first profile a checkout saves for an account that has none: the
 * contact typed at the contact-details step, with the billing details the
 * reservation asks an invoice for. The phone is read in `defaultPhoneRegion`,
 * the region of the locale the contact was validated in.
 */
export const getReservationCustomerProfile = (
  reservation: {
    readonly name: string;
    readonly phone: string;
    readonly billing?: NormalizedReservationOrder["billing"];
  },
  defaultPhoneRegion: string
): CustomerProfileSave => {
  const billing = reservation.billing
    ? Match.value(reservation.billing).pipe(
        Match.when({ invoice: "none" }, () => undefined),
        Match.when({ invoice: "requested" }, ({ address }) => ({
          kind: "personal" as const,
          ...toProfileAddress(address),
        })),
        Match.when({ invoice: "required" }, ({ buyer }) => ({
          kind: "business" as const,
          companyName: buyer.legalName,
          companyId: buyer.companyId,
          ...(buyer.vatId && { vatId: buyer.vatId }),
          ...toProfileAddress(buyer.address),
        })),
        Match.exhaustive
      )
    : undefined;

  return {
    ...splitCustomerName(reservation.name),
    phone: Option.getOrUndefined(
      parsePhoneNumber(reservation.phone, defaultPhoneRegion)
    ),
    ...(billing && { billing }),
  };
};
