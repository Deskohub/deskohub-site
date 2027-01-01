import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import {
  attributePassRefunds,
  getPassCancellationRefund,
  passValidityEnd,
  remainingPassRefundValue,
} from "@deskohub/workspace-domain/features/passes/admin/pass-adjustments";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { currencyCZK } from "@deskohub/workspace-domain/shared/money/currencies";
import {
  currentInstant,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import type { AdminPassDetail } from "@deskohub/workspace-rpc";
import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import { Effect, Option } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
} from "../../../db/database.service";
import {
  customerAccounts,
  orders,
  passAdministrationChanges,
  passEntryClaims,
  passPurchases,
  paymentAttempts,
} from "../../../db/schema";
import { CoworkPassesReleaseGate } from "../backend/cowork-passes-release-gate";
import {
  hasPassSuccessor,
  readUnlimitedPassLatestLastDay,
} from "./pass-change-availability";
import { readAdminPassView } from "./pass-detail-view";

type PassActions = NonNullable<(typeof AdminPassDetail.Type)["actions"]>;
type AuditEntry = PassActions["audit"][number];

const auditStatus = (change: {
  readonly completedAt: Temporal.Instant | null;
  readonly failedAt: Temporal.Instant | null;
}): AuditEntry["status"] => {
  if (change.completedAt) return "completed";
  return change.failedAt ? "failed" : "pending";
};

/** The latest changes staff made to the pass, without the accounts they name. */
const readPassChangeAudit = (db: WorkspaceDatabaseClient, passId: OrderId) =>
  db
    .select({
      requestId: passAdministrationChanges.requestId,
      requestedAt: passAdministrationChanges.requestedAt,
      reason: passAdministrationChanges.reason,
      change: sql<
        AuditEntry["change"]
      >`${passAdministrationChanges.change}->>'_tag'`,
      completedAt: passAdministrationChanges.completedAt,
      failedAt: passAdministrationChanges.failedAt,
      progress: passAdministrationChanges.transferProgress,
    })
    .from(passAdministrationChanges)
    .where(eq(passAdministrationChanges.passId, passId))
    .orderBy(
      desc(passAdministrationChanges.requestedAt),
      desc(passAdministrationChanges.requestId)
    )
    .limit(50)
    .pipe(
      Effect.map((changes) =>
        changes.map(
          ({
            requestedAt,
            completedAt,
            failedAt,
            progress,
            ...change
          }): AuditEntry => ({
            ...change,
            requestedAt: requestedAt.toString(),
            status: auditStatus({ completedAt, failedAt }),
            conflicts: progress?.conflicts ?? [],
            undecided: progress?.undecided ?? [],
            givenAway: progress?.givenAway ?? [],
            cancelled: progress?.cancelled ?? [],
            passed: progress?.passed ?? [],
          })
        )
      )
    );

/**
 * What a pass page needs to offer the changes the pass allows, and their
 * history; none without such a pass or while pass administration is closed.
 */
export const readPassActions = Effect.fn("administration.readPassActions")(
  function* (id: OrderId) {
    const gate = yield* CoworkPassesReleaseGate;
    if (!(yield* gate.isOpen)) return Option.none<PassActions>();
    const { db } = yield* WorkspaceDatabase;
    const [row, claims, audit, validityChanges] = yield* Effect.all(
      [
        db
          .select({
            pass: {
              id: passPurchases.id,
              product: passPurchases.product,
              status: passPurchases.status,
              entryCount: passPurchases.entryCount,
              validFrom: passPurchases.validFrom,
              validUntil: passPurchases.validUntil,
              holderAccountId: passPurchases.holderAccountId,
              holderVersion: passPurchases.holderVersion,
            },
            paymentState: orders.paymentState,
            holderDeletedAt: customerAccounts.deletedAt,
            attempt: {
              provider: paymentAttempts.provider,
              amount: paymentAttempts.amountValue,
              currency: paymentAttempts.currency,
              exponent: paymentAttempts.amountExponent,
              refunded: paymentAttempts.refundedAmountValue,
              target: paymentAttempts.refundTargetValue,
              state: paymentAttempts.refundState,
            },
          })
          .from(passPurchases)
          .innerJoin(orders, eq(orders.id, passPurchases.id))
          .leftJoin(
            customerAccounts,
            eq(customerAccounts.id, passPurchases.holderAccountId)
          )
          .leftJoin(
            paymentAttempts,
            and(
              eq(paymentAttempts.id, orders.activePaymentAttemptId),
              eq(paymentAttempts.state, "paid")
            )
          )
          .where(eq(passPurchases.id, id)),
        db
          .select({
            date: passEntryClaims.date,
            status: passEntryClaims.status,
          })
          .from(passEntryClaims)
          .where(
            and(
              eq(passEntryClaims.passId, id),
              ne(passEntryClaims.status, "released")
            )
          ),
        readPassChangeAudit(db, id),
        db
          .select({ change: passAdministrationChanges.change })
          .from(passAdministrationChanges)
          .where(
            and(
              eq(passAdministrationChanges.passId, id),
              sql`${passAdministrationChanges.change}->>'_tag' = 'validity'`
            )
          )
          .orderBy(
            asc(passAdministrationChanges.requestedAt),
            asc(passAdministrationChanges.requestId)
          ),
      ],
      { concurrency: "unbounded" }
    );
    const [details] = row;
    if (!details) return Option.none<PassActions>();
    const { pass, paymentState, attempt, holderDeletedAt } = details;
    const today = plainDateStringSchema.make(
      getWorkspaceDate(yield* currentInstant).toString()
    );
    const earliest = claims.reduce(
      (last, claim) => (claim.date > last ? claim.date : last),
      today > pass.validFrom ? today : pass.validFrom
    );
    const latest =
      pass.product === "unlimited"
        ? yield* readUnlimitedPassLatestLastDay(db, pass, today)
        : null;
    // The current last day alone is no change to offer.
    const offersLastDay =
      latest === null ||
      earliest < latest ||
      (earliest === latest && passValidityEnd(latest) !== pass.validUntil);
    const successorRefusal =
      pass.product === "unlimited" && (yield* hasPassSuccessor(db, id))
        ? ("successor-present" as const)
        : null;
    // The server admits an Unlimited pass's new period against its holder's account.
    const validityRefusal =
      pass.product === "unlimited" && holderDeletedAt
        ? ("holder-unavailable" as const)
        : successorRefusal;
    const expired = pass.product === "entry-pack" && today >= pass.validUntil;
    const reassignable =
      pass.status === "active" &&
      (pass.product === "unlimited"
        ? today < pass.validFrom
        : claims.length === 0 && !expired);
    const awaitsClaim = claims.some(({ status }) => status === "reserved");
    const captured =
      attempt && attempt.currency === "CZK" && attempt.exponent === 2
        ? attempt
        : null;
    const payable =
      captured?.provider === "nexi" && paymentState === "paid"
        ? captured
        : null;
    const refundLimit = payable
      ? remainingPassRefundValue(
          payable.amount,
          payable.target ?? (payable.state === "required" ? payable.amount : 0),
          payable.refunded ?? 0
        )
      : 0;
    const paid = currencyCZK(payable?.amount ?? 0);
    let rawCancellationRefund = 0;
    if (pass.product === "unlimited") {
      rawCancellationRefund = getPassCancellationRefund({
        product: "unlimited",
        paid,
        validFrom: pass.validFrom,
        today,
      });
    } else if (pass.entryCount) {
      rawCancellationRefund = getPassCancellationRefund({
        product: "entry-pack",
        paid,
        today,
        entryCount: pass.entryCount,
        unusedEntries: Math.max(
          0,
          pass.entryCount - claims.filter(({ date }) => date <= today).length
        ),
      });
    }
    const shortenings = validityChanges.flatMap(({ change }) => {
      if (change._tag !== "validity") return [];
      const from = passValidityEnd(change.lastDay);
      return from < change.expectedValidUntil
        ? [
            {
              from,
              until: change.expectedValidUntil,
              value: change.refundValue,
            },
          ]
        : [];
    });
    // What Nexi already refunded, or still owes, whoever asked for it.
    const earlierRefunds = paid.value - refundLimit;
    const { refundCredits, unassignedRefund } = attributePassRefunds({
      product: pass.product,
      paid,
      validFrom: pass.validFrom,
      refunded: earlierRefunds,
      shortenings,
    });
    const canAdjust =
      (pass.status === "active" ||
        (pass.product === "entry-pack" && pass.status === "depleted")) &&
      !audit.some(({ status }) => status === "pending");
    return Option.some<PassActions>({
      audit,
      adjustment: canAdjust
        ? {
            passId: id,
            holderAccountId: pass.holderAccountId,
            holderVersion: pass.holderVersion,
            product: pass.product,
            validFrom: pass.validFrom,
            validUntil: pass.validUntil,
            validityRange: offersLastDay ? { earliest, latest } : null,
            today,
            paidValue: captured?.amount ?? null,
            complimentary: paymentState === "complimentary",
            refundable: payable !== null,
            refundLimit,
            refundCredits,
            unassignedRefund,
            cancellationRefund: Math.max(
              0,
              rawCancellationRefund - earlierRefunds
            ),
            offersReassignment: !expired || claims.length > 0,
            refusals: {
              validity: validityRefusal,
              reassign: reassignable
                ? successorRefusal
                : ("first-use" as const),
              cancel: awaitsClaim ? ("pending-claims" as const) : null,
            },
          }
        : null,
    });
  }
);

/**
 * One pass as administration shows it, with the changes it allows and their
 * history. The RPC handler and a website that reads its own database share it,
 * so both offer the same.
 */
export const readAdminPassWithActions = Effect.fn(
  "administration.readAdminPassWithActions"
)(function* (passId: OrderId) {
  const view = yield* readAdminPassView(passId);
  if (Option.isNone(view)) return view;
  const actions = yield* readPassActions(passId);
  return Option.some<typeof AdminPassDetail.Type>({
    ...view.value,
    ...(Option.isSome(actions) && { actions: actions.value }),
  });
});
