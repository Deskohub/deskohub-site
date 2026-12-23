import type {
  AdministrationPassWithdrawalDayType,
  AdministrationPassWithdrawalRetryResultType,
  AdministrationPassWithdrawalType,
} from "@deskohub/workspace-admin-api";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import {
  ambiguousPassDayHoldCode,
  givenAwayPassDayCode,
} from "@deskohub/workspace-domain/features/passes/pass-day-marker";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import {
  currentInstant,
  type PlainDate,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, asc, count, eq, inArray, isNull, lte } from "drizzle-orm";
import { Data, Effect, Option } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  contractWithdrawals,
  passEntryClaims,
  passPurchases,
  workspaceReservations,
} from "../../../db/schema";
import { toAdministrationWithdrawalSteps } from "../../administration/administration-withdrawal";
import {
  type ContractWithdrawal,
  toContractWithdrawal,
} from "../../withdrawal/backend/withdrawal.repository";
import { WithdrawalService } from "../../withdrawal/backend/withdrawal.service";
import { getWithdrawalSettlementStatus } from "../../withdrawal/backend/withdrawal-settlement-status";
import { isEntryPackClaimCancelledByWithdrawal } from "../backend/entry-pack-redemption";
import { hasPendingPassChange } from "../backend/pass-administration-pending";
import { passDayMoveJournal } from "../backend/pass-day-move-journal";
import {
  isEndedPassDay,
  judgeUnlimitedPassDays,
  passAccessEnd,
  readUnlimitedPassDays,
} from "../backend/settle-unlimited-pass-days";
import { releaseWithdrawnPassDays } from "../backend/unlimited-pass-withdrawals";

/**
 * A withdrawal normally settles within minutes. After this long staff are
 * told, whatever holds it up, including a settlement job that stopped running.
 */
const heldUpAfter = { hours: 1 } as const;

const passKinds = ["entry-pack", "unlimited-pass"] as const;

const isPassWithdrawal = inArray(contractWithdrawals.contractKind, passKinds);

type WithdrawnPass = {
  readonly purchase: typeof passPurchases.$inferSelect;
  readonly withdrawal: ContractWithdrawal;
  readonly isChanging: boolean;
};

const passWithdrawals = Effect.map(WorkspaceDatabase, ({ db }) =>
  db
    .select({
      purchase: passPurchases,
      withdrawal: contractWithdrawals,
      isChanging: hasPendingPassChange(db, passPurchases.id).mapWith(Boolean),
    })
    .from(contractWithdrawals)
    .innerJoin(
      passPurchases,
      eq(passPurchases.id, contractWithdrawals.contractId)
    )
    .$dynamic()
);

const heldUpBefore = Effect.map(currentInstant, (now) =>
  now.subtract(heldUpAfter)
);

const isHeldUp = (before: Temporal.Instant) =>
  and(
    isPassWithdrawal,
    isNull(contractWithdrawals.settledAt),
    lte(contractWithdrawals.submittedAt, before)
  );

/** How many pass withdrawals are held up. Reads only the database. */
export const countHeldPassWithdrawals = Effect.fn(
  "administration.countHeldPassWithdrawals"
)(function* () {
  const { db } = yield* WorkspaceDatabase;
  const [held] = yield* db
    .select({ total: count() })
    .from(contractWithdrawals)
    .where(isHeldUp(yield* heldUpBefore));
  return held?.total ?? 0;
});

const readHeldPassWithdrawals = Effect.fnUntraced(function* (limit: number) {
  const rows = yield* (yield* passWithdrawals)
    .where(isHeldUp(yield* heldUpBefore))
    .orderBy(asc(contractWithdrawals.submittedAt), asc(contractWithdrawals.id))
    .limit(limit);
  return rows.map(
    ({ withdrawal, ...row }): WithdrawnPass => ({
      ...row,
      withdrawal: toContractWithdrawal(withdrawal),
    })
  );
});

/** The oldest held-up pass withdrawals, for a notice. Reads only the database. */
export const listHeldPassWithdrawalSummaries = Effect.fn(
  "administration.listHeldPassWithdrawalSummaries"
)(function* () {
  const [total, held] = yield* Effect.all([
    countHeldPassWithdrawals(),
    readHeldPassWithdrawals(10),
  ]);
  return {
    total,
    withdrawals: held.map(({ purchase, withdrawal }) => ({
      passId: purchase.id,
      product: purchase.product,
      submittedAt: withdrawal.submittedAt.toString(),
    })),
  };
});

type WithdrawalDay = {
  readonly date: PlainDate;
  readonly reason: AdministrationPassWithdrawalDayType["reason"];
  readonly bookedOn: PlainDate | null;
};

/** The bookings of a withdrawn Entry pack that are still to be cancelled. */
const readPackDays = Effect.fnUntraced(function* ({
  purchase,
  withdrawal,
}: WithdrawnPass) {
  const { db } = yield* WorkspaceDatabase;
  const claims = yield* db
    .select({ date: passEntryClaims.date })
    .from(passEntryClaims)
    .where(
      isEntryPackClaimCancelledByWithdrawal({
        passId: purchase.id,
        submittedOn: plainDateStringSchema.make(
          getWorkspaceDate(withdrawal.submittedAt).toString()
        ),
      })
    )
    .orderBy(asc(passEntryClaims.date));
  return claims.map(
    ({ date }): WithdrawalDay => ({
      date,
      reason: "not-cancelled",
      bookedOn: null,
    })
  );
});

/** The dates whose automatic move to another table hasn't finished. */
const readMovingDates = Effect.fnUntraced(function* (passId: OrderId) {
  const { db } = yield* WorkspaceDatabase;
  const moveJournal = passDayMoveJournal(db);
  const moving = yield* db
    .select({ date: workspaceReservations.serviceDate })
    .from(moveJournal)
    .innerJoin(
      workspaceReservations,
      eq(workspaceReservations.id, moveJournal.reservationId)
    )
    .where(
      and(
        eq(workspaceReservations.passId, passId),
        isNull(moveJournal.settledAt)
      )
    );
  return new Set(moving.flatMap(({ date }) => date ?? []));
});

/**
 * Why each day of a withdrawn Unlimited pass still has a booking, judged from
 * Dotypos as the release judges it, without writing anything.
 */
const readUnlimitedDays = Effect.fnUntraced(function* ({
  purchase,
}: WithdrawnPass) {
  const accessEnd = passAccessEnd(purchase);
  const isAfterAccess = (date: PlainDate) =>
    accessEnd === undefined || date >= accessEnd;
  const { held, unattached } = yield* judgeUnlimitedPassDays(purchase);
  const moving = yield* readMovingDates(purchase.id);
  const days = new Map<PlainDate, WithdrawalDay>();
  for (const { day, bookedOn } of held) {
    if (!isAfterAccess(day.serviceDate) && !isAfterAccess(bookedOn)) continue;
    days.set(day.serviceDate, {
      date: day.serviceDate,
      reason: isAfterAccess(bookedOn) ? "not-cancelled" : "moved-to-kept-day",
      bookedOn,
    });
  }
  for (const day of unattached) {
    if (!isAfterAccess(day.serviceDate)) continue;
    const askedFor =
      day.failureCode === ambiguousPassDayHoldCode
        ? "two-bookings"
        : "booking-not-found";
    days.set(day.serviceDate, {
      date: day.serviceDate,
      reason: day.passDayHoldRequestedAt ? askedFor : "not-cancelled",
      bookedOn: null,
    });
  }
  for (const date of moving) {
    if (isAfterAccess(date))
      days.set(date, { date, reason: "desk-move", bookedOn: null });
  }
  return [...days.values()].toSorted((a, b) => a.date.localeCompare(b.date));
});

/** The days a withdrawal ended while their bookings stayed with another customer. */
const readGivenAwayDates = Effect.fnUntraced(function* (passId: OrderId) {
  const days = yield* readUnlimitedPassDays(passId);
  return days.flatMap((day) =>
    isEndedPassDay(day) && day.failureCode === givenAwayPassDayCode
      ? [day.serviceDate]
      : []
  );
});

/** What still holds the end of the withdrawn pass up. */
const readUnfinishedDays = (withdrawn: WithdrawnPass) => {
  if (withdrawn.withdrawal.contractCancelledAt)
    return Effect.succeed({ blocker: null, days: [] });
  if (withdrawn.isChanging)
    return Effect.succeed({ blocker: "pass-change" as const, days: [] });
  if (withdrawn.purchase.product === "entry-pack")
    return Effect.map(readPackDays(withdrawn), (days) => ({
      blocker: null,
      days,
    }));
  return readUnlimitedDays(withdrawn).pipe(
    Effect.timeout("10 seconds"),
    Effect.map((days) => ({ blocker: null, days })),
    // The withdrawal itself must stay visible while Dotypos can't be read.
    Effect.catch(() =>
      Effect.succeed({ blocker: "dotypos-unavailable" as const, days: [] })
    )
  );
};

const describePassWithdrawal = Effect.fn(
  "administration.describePassWithdrawal"
)(function* (withdrawn: WithdrawnPass) {
  const { purchase, withdrawal } = withdrawn;
  return {
    passId: purchase.id,
    product: purchase.product,
    submittedAt: withdrawal.submittedAt.toString(),
    refundAmount: withdrawal.refundAmount,
    settlement: getWithdrawalSettlementStatus(withdrawal).settlement,
    steps: toAdministrationWithdrawalSteps(withdrawal),
    isHeldUp:
      withdrawal.settledAt === null &&
      Temporal.Instant.compare(withdrawal.submittedAt, yield* heldUpBefore) <=
        0,
    ...(yield* readUnfinishedDays(withdrawn)),
    givenAwayDates: yield* readGivenAwayDates(purchase.id),
  } satisfies AdministrationPassWithdrawalType;
});

/** The oldest held-up pass withdrawals, each with what holds it up. */
export const listHeldPassWithdrawals = Effect.fn(
  "administration.listHeldPassWithdrawals"
)(function* () {
  const [total, held] = yield* Effect.all([
    countHeldPassWithdrawals(),
    readHeldPassWithdrawals(20),
  ]);
  return {
    total,
    withdrawals: yield* Effect.forEach(held, describePassWithdrawal, {
      concurrency: 2,
    }),
  };
});

/** The pass's withdrawal and how far it got; none without a withdrawal. */
export const readPassWithdrawal = Effect.fn(
  "administration.readPassWithdrawal"
)(function* (passId: OrderId) {
  const [row] = yield* (yield* passWithdrawals).where(
    and(isPassWithdrawal, eq(contractWithdrawals.contractId, passId))
  );
  if (!row) return Option.none();
  return Option.some(
    yield* describePassWithdrawal({
      ...row,
      withdrawal: toContractWithdrawal(row.withdrawal),
    })
  );
});

/** The pass has no customer withdrawal to retry. */
export class PassWithdrawalNotFoundError extends Data.TaggedError(
  "PassWithdrawalNotFoundError"
) {}

/**
 * Settles a pass withdrawal now, for staff who fixed what held it up. An
 * Unlimited pass first releases its days, which the settlement leaves to the
 * release job.
 */
export const retryPassWithdrawal = Effect.fn(
  "administration.retry-pass-withdrawal"
)(function* (passId: OrderId) {
  const found = yield* readPassWithdrawal(passId);
  if (Option.isNone(found)) return yield* new PassWithdrawalNotFoundError();
  const { product, steps } = found.value;
  const isEnded = steps.some(
    ({ step, status }) => step === "contract_cancellation" && status === "done"
  );
  if (product === "unlimited" && !isEnded) {
    yield* releaseWithdrawnPassDays(passId).pipe(
      Effect.catch((cause) =>
        Effect.logWarning(
          "Withdrawn Unlimited pass days could not be released",
          { passId, failureTag: cause._tag }
        )
      )
    );
  }
  const withdrawals = yield* WithdrawalService;
  const answer = yield* withdrawals.settleNow({
    kind: product === "unlimited" ? "unlimited-pass" : product,
    id: passId,
  });
  const latest = yield* readPassWithdrawal(passId);
  if (Option.isNone(answer) || Option.isNone(latest))
    return yield* new PassWithdrawalNotFoundError();
  return {
    outcome: answer.value.outcome,
    withdrawal: latest.value,
  } satisfies AdministrationPassWithdrawalRetryResultType;
});
