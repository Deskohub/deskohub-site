"use server";

import { Effect, Schema } from "effect";
import { type Locale, locales } from "@/features/i18n";
import { type OrderId, orderIdSchema } from "@/features/order";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";
import { CoworkPassesReleaseGate } from "./backend/cowork-passes-release-gate";
import { entryPackInvitationResendWithTransport } from "./backend/passes-transport.server";

const resendAction = defineWorkspaceAction(
  {
    operation: "passes.resend-entry-pack-invitation",
    schema: Schema.toStandardSchemaV1(
      Schema.Struct({
        orderId: orderIdSchema,
        locale: Schema.Literals(locales),
      })
    ),
    logInput: false,
  },
  ({ orderId, locale }) =>
    entryPackInvitationResendWithTransport({ orderId, locale }).pipe(
      Effect.provide(CoworkPassesReleaseGate.Live)
    )
);

export async function resendEntryPackInvitation(
  orderId: OrderId,
  locale: Locale
): Promise<"queued" | "unavailable"> {
  const result = await resendAction({ orderId, locale });
  return result?.data ?? "unavailable";
}
