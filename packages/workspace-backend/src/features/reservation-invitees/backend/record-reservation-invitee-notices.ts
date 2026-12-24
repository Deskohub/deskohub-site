import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceTransaction } from "../../../db/database.service";
import {
  reservationInviteeNotices,
  reservationInvitees,
} from "../../../db/schema";
import type { ReservationInviteeNoticeKind } from "../../../db/schema/reservation-invitee-notices";
import { WorkspaceLocks } from "../../../db/workspace-locks";

/**
 * What a transition records for a guest no earlier notice reached or may have
 * reached. They never heard of the booking, so its cancellation is no news to
 * them, and its restoration is their first invitation.
 */
const firstNotice = {
  invitation: "invitation",
  cancellation: null,
  restoration: "invitation",
} as const satisfies Record<
  ReservationInviteeNoticeKind,
  ReservationInviteeNoticeKind | null
>;

/**
 * A booking transition records at most one notice per current recipient in its own
 * transaction. A new transition retires every still-pending older notice so
 * retrying a stale cancellation can never follow a restoration.
 */
export const recordReservationInviteeNotices = Effect.fn(
  "reservationInviteeNotices.record"
)(function* (input: {
  readonly reservationId: WorkspaceReservationId;
  readonly kind: ReservationInviteeNoticeKind;
  readonly occurredAt: Temporal.Instant;
}) {
  const { db } = yield* WorkspaceTransaction;
  const belongsToReservation = eq(
    reservationInvitees.workspaceReservationId,
    input.reservationId
  );
  const guests = db
    .select({ id: reservationInvitees.id })
    .from(reservationInvitees);

  yield* WorkspaceLocks.reservationInviteeNotices(input.reservationId);
  yield* db
    .update(reservationInviteeNotices)
    .set({
      settledAt: input.occurredAt,
      uncertainty: sql`case when ${reservationInviteeNotices.requestStartedAt} is not null then 'superseded' end`,
    })
    .where(
      and(
        isNull(reservationInviteeNotices.settledAt),
        inArray(
          reservationInviteeNotices.inviteeId,
          guests.where(belongsToReservation)
        ),
        or(
          ne(reservationInviteeNotices.kind, input.kind),
          ne(reservationInviteeNotices.occurredAt, input.occurredAt)
        )
      )
    );
  const wasTold = exists(
    db
      .select({ id: reservationInviteeNotices.id })
      .from(reservationInviteeNotices)
      .where(
        and(
          eq(reservationInviteeNotices.inviteeId, reservationInvitees.id),
          isNotNull(reservationInviteeNotices.requestStartedAt)
        )
      )
  );
  const recipients = yield* db
    .select({ id: reservationInvitees.id, told: sql<boolean>`${wasTold}` })
    .from(reservationInvitees)
    .where(and(belongsToReservation, isNotNull(reservationInvitees.keyId)));
  const notices = recipients.flatMap(({ id, told }) => {
    const kind = told ? input.kind : firstNotice[input.kind];
    return kind ? [{ inviteeId: id, kind, occurredAt: input.occurredAt }] : [];
  });
  if (notices.length === 0) return;

  yield* db
    .insert(reservationInviteeNotices)
    .values(notices)
    .onConflictDoNothing();
});
