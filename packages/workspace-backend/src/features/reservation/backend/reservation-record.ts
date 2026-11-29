import {
  type DotyposReservation,
  DotyposReservationSchema,
} from "@deskohub/dotypos";
import { readPassDayMarkers } from "@deskohub/workspace-domain/features/passes/pass-day-marker";
import { hasOpenSpaceMoveMarker } from "@deskohub/workspace-domain/features/reservation/open-space-move-marker";

import { Schema } from "effect";

/**
 * The Dotypos reservation fields Workspace reads to show, place, and check a
 * reservation: no customer link and no free-text note, so it can be shared
 * across requests.
 */
export const ReservationRecordSchema = Schema.Struct({
  id: DotyposReservationSchema.fields.id,
  status: DotyposReservationSchema.fields.status,
  _tableId: DotyposReservationSchema.fields._tableId,
  startDate: DotyposReservationSchema.fields.startDate,
  endDate: DotyposReservationSchema.fields.endDate,
  seats: DotyposReservationSchema.fields.seats,
  unlimitedPassDay: Schema.optionalKey(Schema.Literal(true)),
  openSpaceMoveReplacement: Schema.optionalKey(Schema.Literal(true)),
});

export type ReservationRecord = typeof ReservationRecordSchema.Type;

/** Drops customer links and free-text notes before sharing a reservation. */
export const toReservationRecord = ({
  id,
  status,
  _tableId,
  startDate,
  endDate,
  seats,
  note,
}: ReservationRecord &
  Pick<DotyposReservation, "note">): ReservationRecord => ({
  id,
  status,
  ...(_tableId !== undefined && { _tableId }),
  startDate,
  endDate,
  seats,
  ...(readPassDayMarkers(note).length > 0 && { unlimitedPassDay: true }),
  ...(hasOpenSpaceMoveMarker(note) && { openSpaceMoveReplacement: true }),
});
