import { Schema } from "effect";
import {
  getMeetingRoomReservationDurationKey,
  meetingRoomReservationDurationKeySchema,
  meetingRoomReservationDurationSchema,
} from "./meeting-room-reservation-duration";
import { meetingRoomReservationKind } from "./reservation-kind";

export const workspaceMeetingRoomProductIdentitySchema = Schema.Struct({
  kind: Schema.Literal(meetingRoomReservationKind),
  duration: meetingRoomReservationDurationSchema,
});

export const workspaceMeetingRoomProductTargetSchema = Schema.Struct({
  kind: workspaceMeetingRoomProductIdentitySchema.fields.kind,
});

export type WorkspaceMeetingRoomProductTarget =
  typeof workspaceMeetingRoomProductTargetSchema.Type;

export const storedMeetingRoomReservationDetailsSchema = Schema.Struct({
  kind: workspaceMeetingRoomProductIdentitySchema.fields.kind,
  // Rows written before snapshots recorded the offer, and rows the backfill
  // couldn't resolve, have no duration.
  duration: Schema.optionalKey(
    workspaceMeetingRoomProductIdentitySchema.fields.duration
  ),
  // Dotypos holds the room from the setup start, so the booked start is 15
  // minutes after the stored Dotypos start.
  earlySetup: Schema.optionalKey(Schema.Boolean),
}).annotate({
  identifier: "StoredMeetingRoomReservationDetails",
  description:
    "App-owned meeting-room product identity without Dotypos-owned reservation facts.",
});

export type StoredMeetingRoomReservationDetails =
  typeof storedMeetingRoomReservationDetailsSchema.Type;

type WorkspaceMeetingRoomProductIdentity =
  typeof workspaceMeetingRoomProductIdentitySchema.Type;

export const workspaceMeetingRoomProductKeySchema = Schema.TemplateLiteral([
  workspaceMeetingRoomProductIdentitySchema.fields.kind,
  ":",
  meetingRoomReservationDurationKeySchema,
]);

export type WorkspaceMeetingRoomProductKey =
  typeof workspaceMeetingRoomProductKeySchema.Type;

export const getWorkspaceMeetingRoomProductKey = ({
  duration,
  kind,
}: WorkspaceMeetingRoomProductIdentity): WorkspaceMeetingRoomProductKey =>
  `${kind}:${getMeetingRoomReservationDurationKey(duration)}`;
