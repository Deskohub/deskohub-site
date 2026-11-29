import { createHash } from "node:crypto";
import {
  type CheckoutAttemptId,
  type CheckoutSessionId,
  checkoutAttemptKeySchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { ValidOfficePeople } from "@deskohub/workspace-domain/features/office/office-people";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { getCoworkCheckoutAttemptDetails } from "@deskohub/workspace-domain/features/reservation/cowork-checkout-attempt-details";
import { getMeetingRoomReservationDetails } from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation-pricing";
import type { NormalizedReservationOrder } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { getOfficeReservationDetails } from "@deskohub/workspace-domain/features/reservation/office-reservation-pricing";
import { getTableReservationDetails } from "@deskohub/workspace-domain/features/reservation/table-reservation-pricing";
import { Effect, Match } from "effect";
import { deriveCheckoutLookupKeys } from "../checkout-lookup-keys";

/**
 * Advisory-lock identity of one raw checkout session. It must not depend on
 * the configured key ring, so workers with different active keys serialize
 * on the same lock. The unkeyed domain-separated digest keeps the raw
 * browser ID out of database parameters and query logs.
 */
export const deriveCheckoutSessionLockKey = (
  checkoutSessionId: CheckoutSessionId
): bigint =>
  createHash("sha256")
    .update(checkoutSessionLockDomain)
    .update(checkoutSessionId)
    .digest()
    .readBigInt64BE(0);

const checkoutSessionLockDomain = "deskohub-workspace/checkout-session-lock\0";

export {
  type CheckoutLookupKeys,
  deriveCheckoutSessionKeys,
} from "../checkout-lookup-keys";

export const deriveCheckoutAttemptKeys = Effect.fn(
  "checkoutLookupKeys.deriveAttemptKeys"
)(function* (input: {
  readonly checkoutSessionId: CheckoutSessionId;
  readonly checkoutAttemptId: CheckoutAttemptId;
  readonly reservation: NormalizedReservationOrder;
  readonly entryPackId?: OrderId;
  /**
   * Who is coming to an office booked with a people list, so a replay with
   * other people never reuses the hold. Absent from the payload otherwise,
   * which keeps every other attempt's key as it was.
   */
  readonly people?: ValidOfficePeople;
}) {
  const reservationDetails = Match.value(input.reservation).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: getCoworkCheckoutAttemptDetails,
      "meeting-room": getMeetingRoomReservationDetails,
      office: getOfficeReservationDetails,
      table: getTableReservationDetails,
    })
  );

  return yield* deriveCheckoutLookupKeys(
    {
      checkoutSessionId: input.checkoutSessionId,
      checkoutAttemptId: input.checkoutAttemptId,
      ...(input.entryPackId && { entryPackId: input.entryPackId }),
      reservation: {
        name: input.reservation.name,
        email: input.reservation.email,
        phone: input.reservation.phone,
        billing: input.reservation.billing,
        ...reservationDetails,
        ...(input.people && {
          people: {
            contactAttends: input.people.contactAttends,
            invitees: input.people.invitees,
          },
        }),
      },
    },
    checkoutAttemptKeySchema.make
  );
});
