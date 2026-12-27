import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { getWorkspaceAvailabilityRange } from "@deskohub/workspace-domain/features/reservation/workspace-availability";
import {
  type PlainDate,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { Effect } from "effect";
import type { WorkspaceDatabaseClient } from "../../../db/database.service";
import { passPurchases } from "../../../db/schema";
import { overlapsUnlimitedPassWindow } from "../backend/unlimited-pass-window";

/** Whether a paid or pending renewal continues from this pass. */
export const hasPassSuccessor = Effect.fn("hasPassSuccessor")(function* (
  db: WorkspaceDatabaseClient,
  passId: OrderId
) {
  const [successor] = yield* db
    .select({ id: passPurchases.id })
    .from(passPurchases)
    .where(
      and(
        eq(passPurchases.renewsPassId, passId),
        inArray(passPurchases.status, ["active", "pending_payment"])
      )
    )
    .limit(1);
  return successor !== undefined;
});

/**
 * The latest last day an Unlimited pass can move to: within the booking
 * calendar and before the holder's next Unlimited pass. A pass that already
 * ended can't be extended.
 */
export const readUnlimitedPassLatestLastDay = Effect.fn(
  "readUnlimitedPassLatestLastDay"
)(function* (
  db: WorkspaceDatabaseClient,
  pass: Pick<
    typeof passPurchases.$inferSelect,
    "id" | "holderAccountId" | "validUntil"
  >,
  today: PlainDate
) {
  const dayBefore = (date: PlainDate) =>
    plainDateStringSchema.make(
      Temporal.PlainDate.from(date).subtract({ days: 1 }).toString()
    );
  const currentLastDay = dayBefore(pass.validUntil);
  const horizon = plainDateStringSchema.make(
    getWorkspaceAvailabilityRange(today).to
  );
  if (pass.validUntil < today || horizon <= currentLastDay)
    return currentLastDay;
  const [next] = yield* db
    .select({ validFrom: passPurchases.validFrom })
    .from(passPurchases)
    .where(
      and(
        ne(passPurchases.id, pass.id),
        eq(passPurchases.holderAccountId, pass.holderAccountId),
        overlapsUnlimitedPassWindow(
          passPurchases,
          {
            validFrom: pass.validUntil,
            validUntil: plainDateStringSchema.make(
              Temporal.PlainDate.from(horizon).add({ days: 1 }).toString()
            ),
          },
          true
        )
      )
    )
    .orderBy(asc(passPurchases.validFrom))
    .limit(1);
  if (!next) return horizon;
  return next.validFrom > pass.validUntil
    ? dayBefore(next.validFrom)
    : currentLastDay;
});
