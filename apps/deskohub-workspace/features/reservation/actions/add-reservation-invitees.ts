"use server";

import { Schema } from "effect";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import {
  type AddInviteesOutcome,
  addInviteesWithTransport,
} from "@/features/reservation-invitees/backend/reservation-invitee-transport.server";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";

const add = defineWorkspaceAction(
  {
    operation: "reservation.add-invitees",
    logInput: false,
    schema: Schema.toStandardSchemaV1(
      Schema.Struct({
        orderId: workspaceReservationIdSchema,
        emails: Schema.NonEmptyArray(Schema.String),
      })
    ),
  },
  ({ orderId, emails }, { locale }) =>
    addInviteesWithTransport({ orderId, emails, locale })
);

export const addReservationInvitees = async (
  input: Parameters<typeof add>[0]
): Promise<AddInviteesOutcome> => {
  const result = await add(input);
  return result?.data ?? { status: "failed" };
};
