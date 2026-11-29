import "server-only";

import { createHash } from "node:crypto";
import { deriveCheckoutLookupKeys } from "@deskohub/workspace-backend/features/checkout/backend/checkout-lookup-keys";
import { Effect, Match } from "effect";
import {
  type CheckoutAttemptId,
  type CheckoutSessionId,
  checkoutAttemptKeySchema,
} from "@/features/checkout/checkout-identifiers";
import type { ValidOfficePeople } from "@/features/office/office-people";
import type { OrderId } from "@/features/order";
import { getCoworkCheckoutAttemptDetails } from "@/features/reservation/cowork-reservation";
import { getMeetingRoomReservationDetails } from "@/features/reservation/meeting-room-reservation";
import { getOfficeReservationDetails } from "@/features/reservation/office-reservation";
import type { ReservationOrderData } from "@/features/reservation/reservation-order";
import { getTableReservationDetails } from "@/features/reservation/table-reservation";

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
} from "@deskohub/workspace-backend/features/checkout/backend/checkout-lookup-keys";

export const deriveCheckoutAttemptKeys = Effect.fn(
  "checkoutLookupKeys.deriveAttemptKeys"
)(function* (input: {
  readonly checkoutSessionId: CheckoutSessionId;
  readonly checkoutAttemptId: CheckoutAttemptId;
  readonly reservation: ReservationOrderData;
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
