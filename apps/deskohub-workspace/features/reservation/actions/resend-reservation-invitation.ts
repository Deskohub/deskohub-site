"use server";

import { Schema } from "effect";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import {
  type ResendOutcome,
  resendInvitationWithTransport,
} from "@/features/reservation-invitees/backend/reservation-invitee-transport.server";
import { reservationInviteeIdSchema } from "@/features/reservation-invitees/reservation-invitee";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";

const resend = defineWorkspaceAction(
  {
    operation: "reservation.resend-invitation",
    logInput: false,
    schema: Schema.toStandardSchemaV1(
      Schema.Struct({
        orderId: workspaceReservationIdSchema,
        inviteeId: reservationInviteeIdSchema,
      })
    ),
  },
  ({ orderId, inviteeId }, { locale }) =>
    resendInvitationWithTransport({ orderId, inviteeId, locale })
);

/** The timestamps cross the Server Action boundary as ISO strings. */
export const resendReservationInvitation = async (
  input: Parameters<typeof resend>[0]
): Promise<ResendOutcome> => {
  const result = await resend(input);
  return result?.data ?? { status: "failed" };
};
