import { and, eq, gt, isNotNull, lte, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  administrationActions,
  passAdministrationChanges,
} from "../../../db/schema";

/**
 * Gives every pass change recorded as pending the outcome it had since. The
 * pending action is recorded only after its request answered, which can be
 * after the change itself ended, so this looks for all of them each time.
 *
 * A pass has one unfinished change at a time, so an action recorded as pending
 * belongs to the pass's latest change at that moment.
 */
export const settlePassChangeRecords = Effect.fn("settlePassChangeRecords")(
  function* () {
    const { db } = yield* WorkspaceDatabase;
    const newer = alias(passAdministrationChanges, "newer_pass_change");
    yield* db
      .update(administrationActions)
      .set({
        outcome: sql`case when ${passAdministrationChanges.completedAt} is not null then 'succeeded' else 'failed' end`,
        failure: sql`case when ${passAdministrationChanges.completedAt} is not null then null else 'PassChangeFailed' end`,
        finishedAt: sql`greatest(${administrationActions.finishedAt}, ${passAdministrationChanges.completedAt}, ${passAdministrationChanges.failedAt})`,
      })
      .from(passAdministrationChanges)
      .where(
        and(
          eq(administrationActions.outcome, "pending"),
          eq(
            administrationActions.changedRecordId,
            passAdministrationChanges.passId
          ),
          eq(
            administrationActions.operation,
            sql`'AdminPasses.changePass.' || (${passAdministrationChanges.change}->>'_tag')`
          ),
          or(
            isNotNull(passAdministrationChanges.completedAt),
            isNotNull(passAdministrationChanges.failedAt)
          ),
          lte(
            passAdministrationChanges.requestedAt,
            administrationActions.finishedAt
          ),
          notExists(
            db
              .select({ id: newer.requestId })
              .from(newer)
              .where(
                and(
                  eq(newer.passId, passAdministrationChanges.passId),
                  gt(newer.requestedAt, passAdministrationChanges.requestedAt),
                  lte(newer.requestedAt, administrationActions.finishedAt)
                )
              )
          )
        )
      );
  }
);
