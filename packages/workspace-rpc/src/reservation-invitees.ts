import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { Mutation } from "./cache-tags";
import { CallerContext } from "./caller";

export const AddReservationInviteesRequest = Schema.Struct({
  orderId: Schema.NonEmptyString,
  emails: Schema.NonEmptyArray(Schema.String),
});

export const ResendReservationInvitationRequest = Schema.Struct({
  orderId: Schema.NonEmptyString,
  inviteeId: Schema.NonEmptyString,
});

/** Invitees added, or why the reservation took none. */
export const ReservationInviteesAddition = Schema.Union([
  Schema.Struct({ status: Schema.Literal("added"), added: Schema.Int }),
  Schema.Struct({
    status: Schema.Literal("refused"),
    reason: Schema.Literals([
      "not-found",
      "not-confirmed",
      "ended",
      "invalid-email",
      "duplicate",
      "capacity",
    ]),
  }),
]);

/** The invitation sent again, or when it may be. */
export const ReservationInvitationResend = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("sent"),
    resendAvailableAt: Schema.String,
  }),
  Schema.Struct({ status: Schema.Literal("cooldown"), retryAt: Schema.String }),
]);

export class ReservationInvitationUnavailable extends Schema.TaggedError<ReservationInvitationUnavailable>()(
  "ReservationInvitationUnavailable",
  {}
) {}

export class ReservationInviteeRpcs extends RpcGroup.make(
  Rpc.make("ReservationInvitees.add", {
    payload: AddReservationInviteesRequest,
    success: Mutation(ReservationInviteesAddition),
    error: ReservationInvitationUnavailable,
  }),
  Rpc.make("ReservationInvitees.resend", {
    payload: ResendReservationInvitationRequest,
    success: Mutation(ReservationInvitationResend),
    error: ReservationInvitationUnavailable,
  })
).middleware(CallerContext) {}
