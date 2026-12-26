import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  getWorkspaceMeetingRoomPriceForDuration,
  getWorkspaceProductByTier,
} from "@deskohub/workspace-domain/features/checkout/product-catalog";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation.i18n";
import { getStoredCoworkReservationDetails } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-product";
import { getStoredMeetingRoomReservationDetails } from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation.i18n";
import { getMeetingRoomReservationInterval } from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation-time";
import type {
  StoredWorkspaceReservationDetails,
  WorkspaceReservationId,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { reviewSampleOrderId } from "./review-sample-order-id";

/**
 * A reservation in a review account's sandbox: a sample the account always
 * shows, or a simulated hold one of its bookings made. Nothing behind it
 * exists in Dotypos, Nexi, or the reservation ledger.
 *
 * `state` is what the reviewer sees: an `open` hold awaits a payment that the
 * sandbox never takes, a superseded hold is `cancelled`, a lapsed one
 * `expired`, and a sample is a `completed` (paid and confirmed) booking.
 */
export type ReviewSandboxReservation = {
  readonly orderId: WorkspaceReservationId;
  readonly details: StoredWorkspaceReservationDetails;
  /** The booked start, which excludes a meeting room's early setup. */
  readonly startsAt: Temporal.Instant;
  /** When a meeting room booked with early setup is held from. */
  readonly setupStartsAt?: Temporal.Instant;
  readonly endsAt: Temporal.Instant;
  readonly seats: number;
  readonly total: Money;
  readonly state: "open" | "cancelled" | "expired" | "completed";
};

const meetingRoomSampleDuration = { unit: "hour", amount: 4 } as const;

/**
 * The fully populated history every review account shows: a cowork day it
 * used last week and a meeting room booked for later this week, dated
 * relative to today in the Workspace's time zone.
 */
export const getReviewSampleReservations = (
  accountId: CustomerAccountId,
  now: Temporal.Instant
): readonly ReviewSandboxReservation[] => {
  const today = getCurrentWorkspaceDate(now);
  const coworkDay = getCoworkReservationInterval(
    "open-space",
    today.subtract({ days: 7 }).toString()
  );
  const meetingRoom = getMeetingRoomReservationInterval(
    `${today.add({ days: 3 }).toString()}T09:00`,
    meetingRoomSampleDuration
  );

  return [
    {
      orderId: reviewSampleOrderId(accountId, "past-cowork-day"),
      details: getStoredCoworkReservationDetails({
        entryTier: "open-space",
        coffee: false,
      }),
      startsAt: Temporal.Instant.from(coworkDay.startsAt),
      endsAt: Temporal.Instant.from(coworkDay.endsAt),
      seats: 1,
      total: getWorkspaceProductByTier("open-space").price,
      state: "completed",
    },
    ...(meetingRoom
      ? [
          {
            orderId: reviewSampleOrderId(accountId, "upcoming-meeting-room"),
            details: getStoredMeetingRoomReservationDetails({
              kind: "meeting-room",
              duration: meetingRoomSampleDuration,
            }),
            startsAt: Temporal.Instant.from(meetingRoom.startsAt),
            endsAt: Temporal.Instant.from(meetingRoom.endsAt),
            seats: 1,
            total: getWorkspaceMeetingRoomPriceForDuration(
              meetingRoomSampleDuration
            ),
            state: "completed" as const,
          },
        ]
      : []),
  ];
};
