import { Match } from "effect";
import type { makeBillingIdentitySchemas } from "./billing-identity-schema";
import type { makeReservationBillingSelectionSchema } from "./reservation-billing-selection-schema";

type InvoiceBuyer = ReturnType<
  typeof makeBillingIdentitySchemas
>["invoiceBuyerSchema"]["Type"];
type ReservationBillingSelection = ReturnType<
  typeof makeReservationBillingSelectionSchema
>["Type"];

export const getReservationInvoiceBuyer = (input: {
  readonly billing: ReservationBillingSelection;
  readonly customerName: string;
}): InvoiceBuyer | undefined =>
  Match.value(input.billing).pipe(
    Match.when({ purpose: "personal", invoice: "none" }, () => undefined),
    Match.when(
      { purpose: "personal", invoice: "requested" },
      ({ address }) => ({
        kind: "person" as const,
        legalName: input.customerName,
        address,
      })
    ),
    Match.when({ purpose: "business" }, ({ buyer }) => buyer),
    Match.exhaustive
  );
