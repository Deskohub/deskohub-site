"use client";

import { customerApiClientHeader } from "@deskohub/workspace-customer-api/client-header";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { WorkspaceReservationKind } from "@deskohub/workspace-domain/features/reservation/reservation-kind";
import { useQuery } from "@tanstack/react-query";
import { Schema } from "effect";
import type { Locale } from "@/features/i18n";
import { reservationStatusPath } from "@/features/reservation/routes";
import { ReservationRepeatedBooking } from "./reservation-repeated-booking";

/** When, and for a visit to the open space also where, the form would book. */
export type RequestedReservationTime = {
  readonly kind: WorkspaceReservationKind;
  readonly entryTier?: string;
  readonly startsAt: string;
  readonly endsAt: string;
};

const ownReservationsSchema = Schema.Struct({
  current: Schema.Array(
    Schema.Struct({
      orderId: Schema.optional(workspaceReservationIdSchema),
      /** Absent, or another customer, when the account itself booked it. */
      party: Schema.optional(Schema.Struct({ kind: Schema.String })),
      product: Schema.Struct({
        kind: Schema.String,
        family: Schema.optional(Schema.String),
        tier: Schema.optional(Schema.String),
      }),
      startsAt: Schema.NullOr(Schema.String),
      endsAt: Schema.NullOr(Schema.String),
      setupStartsAt: Schema.optional(Schema.String),
      status: Schema.String,
    })
  ),
});

type OwnReservations = typeof ownReservationsSchema.Type;

const decodeOwnReservations = Schema.decodeUnknownPromise(
  ownReservationsSchema
);

const loadOwnReservations = async (signal: AbortSignal) => {
  const response = await fetch("/api/customer/reservations", {
    signal,
    headers: { [customerApiClientHeader.name]: customerApiClientHeader.value },
  });
  if (!response.ok) throw new Error("Own reservations could not be loaded");
  return decodeOwnReservations(await response.json());
};

const isBefore = (left: string, right: string) =>
  Temporal.Instant.compare(left, right) < 0;

/** The order of the customer's own booking that holds the requested place. */
const findOwnOrder = (
  { current }: OwnReservations,
  requested: RequestedReservationTime
): WorkspaceReservationId | undefined =>
  current.find(
    ({ endsAt, party, product, setupStartsAt, startsAt, status }) => {
      const from = setupStartsAt ?? startsAt;
      return (
        (status === "pending" || status === "confirmed") &&
        (party === undefined || party.kind === "booked-for") &&
        (product.family ?? product.kind) === requested.kind &&
        product.tier === requested.entryTier &&
        from !== null &&
        endsAt !== null &&
        isBefore(from, requested.endsAt) &&
        isBefore(requested.startsAt, endsAt)
      );
    }
  )?.orderId;

/**
 * Leads a signed-in customer to their own booking when it is what makes the
 * place they picked unavailable, as after a reload or in a new tab. Anyone
 * else's booking stays just unavailable: only the customer's own are read.
 */
export function ReservationOwnBooking({
  locale,
  requested,
}: {
  readonly locale: Locale;
  readonly requested: RequestedReservationTime;
}) {
  const reservations = useQuery({
    queryKey: ["own-reservations"],
    queryFn: ({ signal }) => loadOwnReservations(signal),
    retry: false,
  });
  const orderId =
    reservations.data && findOwnOrder(reservations.data, requested);

  return (
    <div className="empty:hidden" role="status">
      {orderId && (
        <ReservationRepeatedBooking
          booking={{
            orderId,
            noOtherPlace: true,
            bookingUrl: `/${locale}${reservationStatusPath}/${orderId}`,
          }}
          locale={locale}
        />
      )}
    </div>
  );
}
