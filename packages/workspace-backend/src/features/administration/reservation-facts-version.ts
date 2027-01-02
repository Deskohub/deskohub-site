import { createHash } from "node:crypto";
import type { DotyposCustomer } from "@deskohub/dotypos";
import type { AdministrationReservationPaymentFactsType } from "@deskohub/workspace-admin-api";
import { getAdministrationReservationProduct } from "@deskohub/workspace-domain/features/administration/reservation-product";
import type { StoredWorkspaceReservationDetails } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { nameAdministrationCustomer } from "./customer-identity";

/**
 * Stands for everything staff read before they cancel or restore a booking:
 * whose it is, what, when, and its money. The reservation's detail issues it,
 * and the change works it out again from what Dotypos and Workspace hold then,
 * so staff can't confirm a booking that moved or was paid since. Only a
 * digest leaves the server, so a request repeats no name.
 */
export const getReservationFactsVersion = ({
  customer,
  interval,
  now,
  paymentFacts: { amounts, funding, passEntry },
  reservationDetails,
}: {
  /** Null when Dotypos couldn't name them, which staff were shown too. */
  readonly customer: DotyposCustomer | null;
  /** The booked time, after any early setup; null when it can't be read. */
  readonly interval: {
    readonly startsAt: Temporal.Instant;
    readonly endsAt: Temporal.Instant;
  } | null;
  readonly now: Date;
  readonly paymentFacts: AdministrationReservationPaymentFactsType;
  readonly reservationDetails: StoredWorkspaceReservationDetails;
}) => {
  const product = getAdministrationReservationProduct(reservationDetails);
  const money = ({
    currency,
    exponent,
    value,
  }: (typeof amounts)[number]["paid"]) => [currency, exponent, value];
  return createHash("sha256")
    .update(
      JSON.stringify([
        customer && [
          customer.id,
          nameAdministrationCustomer(customer, now).displayName,
        ],
        [product.kind, product.kind === "cowork" ? product.tier : null],
        interval && [
          interval.startsAt.epochMilliseconds,
          interval.endsAt.epochMilliseconds,
        ],
        funding,
        passEntry,
        amounts.map(({ dropped, paid, returned, toReturn }) =>
          [paid, returned, toReturn, dropped].map(money)
        ),
      ])
    )
    .digest("base64url");
};
