"use client";

import { customerApiClientHeader } from "@deskohub/workspace-customer-api/client-header";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { WorkspaceReservationKind } from "@deskohub/workspace-domain/features/reservation/reservation-kind";
import { skipToken, useQuery } from "@tanstack/react-query";
import { Schema } from "effect";
import { useAccountIdentity } from "@/features/account/followed-account";
import type { Locale } from "@/features/i18n";
import { reservationStatusPath } from "@/features/reservation/routes";
import { ReservationRepeatedBooking } from "./reservation-repeated-booking";

/** When, and for a visit to the open space also where, the form would book. */
export type RequestedReservationTime = {
  readonly kind: WorkspaceReservationKind;
  readonly entryTier?: string;
  readonly startsAt: string;
  readonly endsAt: string;
  /** Set when only this workstation is taken, and other places are free. */
  readonly takenMonitorOption?: string;
  /** Set when another place is free, so the booking isn't the last one. */
  readonly otherPlaceFree?: boolean;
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
      bookedSelection: Schema.optional(
        Schema.Struct({
          selection: Schema.Struct({
            monitorOption: Schema.optional(Schema.String),
          }),
        })
      ),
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

/** The customer's own booking that holds the requested place. */
const findOwnBooking = (
  { current }: OwnReservations,
  requested: RequestedReservationTime
) =>
  current.find(
    ({
      bookedSelection,
      endsAt,
      party,
      product,
      setupStartsAt,
      startsAt,
      status,
    }) => {
      const from = setupStartsAt ?? startsAt;
      return (
        (status === "pending" || status === "confirmed") &&
        (party === undefined || party.kind === "booked-for") &&
        (product.family ?? product.kind) === requested.kind &&
        product.tier === requested.entryTier &&
        (requested.takenMonitorOption === undefined ||
          bookedSelection?.selection.monitorOption ===
            requested.takenMonitorOption) &&
        from !== null &&
        endsAt !== null &&
        isBefore(from, requested.endsAt) &&
        isBefore(requested.startsAt, endsAt)
      );
    }
  );

/**
 * Leads a signed-in customer to their own booking when it is what makes the
 * place they picked unavailable, as after a reload or in a new tab. Anyone
 * else's booking stays just unavailable: only the customer's own are read, for
 * the account signed in now, and nothing shows until that read succeeded.
 */
export function ReservationOwnBooking({
  locale,
  requested,
}: {
  readonly locale: Locale;
  readonly requested: RequestedReservationTime;
}) {
  const identity = useAccountIdentity();
  const account =
    identity.status === "authenticated" ? identity.accountId : undefined;
  const { data, isFetching, isSuccess } = useQuery({
    queryKey: ["own-reservations", account],
    queryFn: account ? ({ signal }) => loadOwnReservations(signal) : skipToken,
    retry: false,
    gcTime: 0,
  });
  // A failed refresh keeps the earlier answer, which may no longer be theirs.
  const booking =
    isSuccess && !isFetching ? findOwnBooking(data, requested) : undefined;
  const orderId = booking?.orderId;

  return (
    <div className="empty:hidden" role="status">
      {orderId && (
        <ReservationRepeatedBooking
          booking={{
            orderId,
            payment: booking?.status === "confirmed" ? "paid" : "pending",
            ...(!requested.otherPlaceFree && { noOtherPlace: true }),
            bookingUrl: `/${locale}${reservationStatusPath}/${orderId}`,
          }}
          locale={locale}
        />
      )}
    </div>
  );
}
