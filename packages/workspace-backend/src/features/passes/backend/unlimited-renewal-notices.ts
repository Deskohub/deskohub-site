import type { EmailRecipient } from "@deskohub/email";
import {
  and,
  asc,
  eq,
  isNotNull,
  isNull,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  unlimitedRenewalAgreements as agreements,
  unlimitedRenewalNotices as notices,
  passPurchases,
  type UnlimitedRenewalNoticeKind,
} from "../../../db/schema";
import { authUser } from "../../../db/schema/auth";
import {
  internalWorkspaceEmailRecipientFor,
  workspaceEmailRecipient,
} from "../../../shared/backend/email/workspace-email-recipients";
import { renewalAmount } from "./unlimited-auto-renewals";

const claimLeaseMinutes = 15;

type RenewalNoticeRow = {
  readonly agreement: typeof agreements.$inferSelect;
  readonly notice: typeof notices.$inferSelect;
  readonly pass: Pick<typeof passPurchases.$inferSelect, "id" | "locale">;
  readonly login: Pick<
    typeof authUser.$inferSelect,
    "email" | "name" | "locale"
  > | null;
};

const isStaffNotice = (kind: UnlimitedRenewalNoticeKind) =>
  kind.startsWith("staff-");

/** Only a staff notice goes out for a customer without a login. */
const recipientOf = ({ notice, login }: RenewalNoticeRow): EmailRecipient => {
  if (!login) return workspaceEmailRecipient;
  if (isStaffNotice(notice.kind))
    return internalWorkspaceEmailRecipientFor(login.email);
  const name = login.name.trim();
  return { email: login.email, ...(name && { name }) };
};

/** What an email about one planned renewal is written from. */
const describeNotice = (row: RenewalNoticeRow) => {
  const { agreement, notice, pass, login } = row;
  return {
    agreementId: agreement.id,
    kind: notice.kind,
    passId: pass.id,
    /** The renewal's own order, once its charge began. */
    chargedOrderId: agreement.chargeStartedAt && agreement.renewalOrderId,
    acceptedAttemptId: agreement.acceptedAttemptId,
    renewalOn: notice.renewalOn,
    amount: renewalAmount(agreement),
    problem: agreement.renewalProblem,
    locale: login?.locale ?? pass.locale,
    recipient: recipientOf(row),
  };
};

export type RenewalNotice = ReturnType<typeof describeNotice>;

const claimRenewalNotices = Effect.fnUntraced(function* (input: {
  readonly kind: UnlimitedRenewalNoticeKind;
  readonly now: Temporal.Instant;
  readonly limit: number;
  readonly only?: SQL;
}) {
  const { db, transaction } = yield* WorkspaceDatabase;
  const { now } = input;
  return yield* transaction(
    Effect.gen(function* () {
      const rows = yield* db
        .select({
          agreement: agreements,
          notice: notices,
          pass: { id: passPurchases.id, locale: passPurchases.locale },
          login: {
            email: authUser.email,
            name: authUser.name,
            locale: authUser.locale,
          },
        })
        .from(notices)
        .innerJoin(agreements, eq(agreements.id, notices.agreementId))
        .innerJoin(
          passPurchases,
          eq(passPurchases.id, agreements.currentPassId)
        )
        .leftJoin(
          authUser,
          and(
            eq(authUser.id, agreements.accountId),
            eq(authUser.emailVerified, true),
            isNull(authUser.deletionRequestedAt)
          )
        )
        .where(
          and(
            eq(notices.kind, input.kind),
            isStaffNotice(input.kind) ? undefined : isNotNull(authUser.id),
            or(
              eq(notices.state, "pending"),
              and(
                eq(notices.state, "sending"),
                lte(notices.claimExpiresAt, now)
              )
            ),
            input.only
          )
        )
        // A failed send goes to the back of the queue.
        .orderBy(asc(notices.updatedAt), asc(notices.agreementId))
        .limit(input.limit)
        .for("update", { of: notices, skipLocked: true });
      return yield* Effect.forEach(
        rows,
        Effect.fnUntraced(function* (row) {
          const claimToken = crypto.randomUUID();
          yield* db
            .update(notices)
            .set({
              state: "sending",
              attemptCount: sql`${notices.attemptCount} + 1`,
              claimToken,
              claimExpiresAt: now.add({ minutes: claimLeaseMinutes }),
              updatedAt: now,
            })
            .where(isNotice(row.notice));
          return { claimToken, row };
        })
      );
    })
  );
});

const isNotice = ({
  agreementId,
  kind,
  renewalOn,
}: typeof notices.$inferSelect) =>
  and(
    eq(notices.agreementId, agreementId),
    eq(notices.kind, kind),
    eq(notices.renewalOn, renewalOn)
  );

/**
 * Sends the queued emails of one kind, each under a lease, so two runs never
 * send the same one and an interrupted send is tried again.
 */
export const deliverRenewalNotices = Effect.fn("deliverRenewalNotices")(
  function* <E, R>(input: {
    readonly kind: UnlimitedRenewalNoticeKind;
    readonly now: Temporal.Instant;
    readonly limit: number;
    readonly only?: SQL;
    readonly send: (notice: RenewalNotice) => Effect.Effect<unknown, E, R>;
  }) {
    const { db } = yield* WorkspaceDatabase;
    let sent = 0;
    let failed = 0;
    for (const { claimToken, row } of yield* claimRenewalNotices(input)) {
      const delivered = yield* input.send(describeNotice(row)).pipe(
        Effect.as(true),
        Effect.catch(() =>
          Effect.logWarning("Unlimited renewal notice could not be sent", {
            kind: input.kind,
          }).pipe(Effect.as(false))
        )
      );
      yield* db
        .update(notices)
        .set({
          state: delivered ? "sent" : "pending",
          claimToken: null,
          claimExpiresAt: null,
          sentAt: delivered ? input.now : null,
          updatedAt: input.now,
        })
        .where(and(isNotice(row.notice), eq(notices.claimToken, claimToken)));
      if (delivered) sent++;
      else failed++;
    }
    return { sent, failed };
  }
);
