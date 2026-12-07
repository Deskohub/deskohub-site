import { getMeetingRoomReservationDate } from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation-time";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Match } from "effect";
import type { AccountingDocumentSnapshot } from "./accounting-document-snapshot-schema";

/**
 * Prague date the snapshot's reservation starts. Discount-code service dates
 * are judged on it, so an overnight or multi-day reservation's later days
 * never count.
 */
export const getAccountingDocumentSnapshotFirstServiceDate = (
  snapshot: AccountingDocumentSnapshot
): string =>
  Match.value(snapshot.reservation).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: (reservation) => reservation.date,
      "meeting-room": getMeetingRoomReservationDate,
      office: (reservation) => reservation.startsOn,
      table: ({ startsAt }) =>
        plainDateStringSchema.make(
          getWorkspaceDate(Temporal.Instant.from(startsAt)).toString()
        ),
    })
  );
