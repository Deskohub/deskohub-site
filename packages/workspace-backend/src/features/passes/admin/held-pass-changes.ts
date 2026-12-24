import type { AdministrationHeldPassChangeType } from "@deskohub/workspace-admin-api";
import { and, asc, count, eq, lte } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { passAdministrationChanges, passPurchases } from "../../../db/schema";
import { pendingPassChange } from "../backend/pending-pass-change";
import { heldUpBefore } from "./held-up";
import { listUnreleasedPasses } from "./unreleased-passes";

const isHeldUp = (before: Temporal.Instant) =>
  and(pendingPassChange, lte(passAdministrationChanges.requestedAt, before));

/** How many pass changes are held up. Reads only the database. */
export const countHeldPassChanges = Effect.fn(
  "administration.countHeldPassChanges"
)(function* () {
  const { db } = yield* WorkspaceDatabase;
  const [held] = yield* db
    .select({ total: count() })
    .from(passAdministrationChanges)
    .where(isHeldUp(yield* heldUpBefore));
  return held?.total ?? 0;
});

/**
 * The oldest held-up pass changes, and the ended passes whose bookings are
 * still there without any change to list them under.
 */
export const listHeldPassChanges = Effect.fn(
  "administration.listHeldPassChanges"
)(function* () {
  const { db } = yield* WorkspaceDatabase;
  const [total, unreleased, held] = yield* Effect.all([
    countHeldPassChanges(),
    listUnreleasedPasses(),
    db
      .select({
        passId: passAdministrationChanges.passId,
        product: passPurchases.product,
        change: passAdministrationChanges.change,
        requestedAt: passAdministrationChanges.requestedAt,
        lastAttemptAt: passAdministrationChanges.lastAttemptAt,
        holdRollbackAt: passAdministrationChanges.holdRollbackAt,
        progress: passAdministrationChanges.transferProgress,
      })
      .from(passAdministrationChanges)
      .innerJoin(
        passPurchases,
        eq(passPurchases.id, passAdministrationChanges.passId)
      )
      .where(isHeldUp(yield* heldUpBefore))
      .orderBy(
        asc(passAdministrationChanges.requestedAt),
        asc(passAdministrationChanges.requestId)
      )
      .limit(20),
  ]);
  return {
    total,
    changes: held.map(
      ({ change, holdRollbackAt, lastAttemptAt, progress, ...row }) =>
        ({
          passId: row.passId,
          product: row.product,
          change: change._tag,
          requestedAt: row.requestedAt.toString(),
          lastAttemptAt: lastAttemptAt?.toString() ?? null,
          isBeingUndone:
            holdRollbackAt !== null || progress?.rollingBack === true,
          days: progress?.conflicts ?? [],
        }) satisfies AdministrationHeldPassChangeType
    ),
    unreleased,
  };
});
