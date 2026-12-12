import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { unlimitedAutoRenewalReminderLeadDays } from "@deskohub/workspace-domain/features/passes/unlimited-auto-renewal-reminder";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, asc, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
} from "../../../db/database.service";
import {
  unlimitedAutoRenewalAuthorizations as authorizations,
  customerAccounts,
  unlimitedAutoRenewalReminderDeliveries as deliveries,
  orders,
  passPurchases,
  paymentAttempts,
} from "../../../db/schema";
import { authUser } from "../../../db/schema/auth";
import { workspaceCallbackOriginConfig } from "../../../shared/deployment/workspace-url.config";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "./cowork-unlimited-auto-renewal-release-gate";
import { sendUnlimitedAutoRenewalReminderEmail } from "./unlimited-auto-renewal-reminder-email";
import {
  eligibleUnlimitedRenewalSource,
  unlimitedRenewalIntentOpen,
} from "./unlimited-auto-renewals";

const claimLeaseMinutes = 15;

type ReminderRow = {
  readonly paymentAttemptId: typeof authorizations.$inferSelect.paymentAttemptId;
  readonly renewalOn: typeof authorizations.$inferSelect.nextRenewalOn;
  readonly orderId: typeof passPurchases.$inferSelect.id;
  readonly amountValue: number;
  readonly amountExponent: number;
  readonly currency: string;
  readonly email: string;
  readonly name: string;
  readonly locale: SupportedLocale | null;
  readonly purchaseLocale: SupportedLocale;
};

type ClaimedReminder = ReminderRow & {
  readonly claimToken: string;
};

const renewalSources = (
  db: WorkspaceDatabaseClient,
  renewalOn: typeof authorizations.$inferSelect.nextRenewalOn
) => {
  return db
    .select({
      paymentAttemptId: authorizations.paymentAttemptId,
      renewalOn: authorizations.nextRenewalOn,
    })
    .from(authorizations)
    .innerJoin(
      paymentAttempts,
      eq(paymentAttempts.id, authorizations.paymentAttemptId)
    )
    .innerJoin(
      orders,
      and(
        eq(orders.id, paymentAttempts.orderId),
        eq(orders.activePaymentAttemptId, paymentAttempts.id),
        eq(paymentAttempts.provider, "nexi")
      )
    )
    .innerJoin(passPurchases, eq(passPurchases.id, orders.id))
    .innerJoin(
      customerAccounts,
      eq(customerAccounts.id, passPurchases.holderAccountId)
    )
    .innerJoin(authUser, eq(authUser.id, customerAccounts.id))
    .where(
      and(
        eq(authorizations.nextRenewalOn, renewalOn),
        isNotNull(authorizations.providerContractId),
        unlimitedRenewalIntentOpen,
        eligibleUnlimitedRenewalSource,
        eq(authUser.emailVerified, true),
        isNull(authUser.deletionRequestedAt)
      )
    );
};

const insertDueReminders = (
  db: WorkspaceDatabaseClient,
  renewalOn: typeof authorizations.$inferSelect.nextRenewalOn
) => {
  const dueRows = renewalSources(db, renewalOn);
  return db
    .insert(deliveries)
    .select(dueRows)
    .onConflictDoNothing({
      target: [deliveries.paymentAttemptId, deliveries.renewalOn],
    });
};

const claimDueReminders = Effect.fnUntraced(function* (
  db: WorkspaceDatabaseClient,
  input: {
    readonly now: Temporal.Instant;
    readonly renewalOn: typeof authorizations.$inferSelect.nextRenewalOn;
    readonly limit: number;
  }
) {
  const now = input.now;
  const rows = yield* db
    .select({
      paymentAttemptId: deliveries.paymentAttemptId,
      renewalOn: deliveries.renewalOn,
      orderId: passPurchases.id,
      amountValue: authorizations.amountValue,
      amountExponent: authorizations.amountExponent,
      currency: authorizations.currency,
      email: authUser.email,
      name: authUser.name,
      locale: authUser.locale,
      purchaseLocale: passPurchases.locale,
    })
    .from(deliveries)
    .innerJoin(
      authorizations,
      and(
        eq(authorizations.paymentAttemptId, deliveries.paymentAttemptId),
        eq(authorizations.nextRenewalOn, deliveries.renewalOn)
      )
    )
    .innerJoin(
      paymentAttempts,
      eq(paymentAttempts.id, authorizations.paymentAttemptId)
    )
    .innerJoin(
      orders,
      and(
        eq(orders.id, paymentAttempts.orderId),
        eq(orders.activePaymentAttemptId, paymentAttempts.id),
        eq(paymentAttempts.provider, "nexi")
      )
    )
    .innerJoin(passPurchases, eq(passPurchases.id, orders.id))
    .innerJoin(
      customerAccounts,
      eq(customerAccounts.id, passPurchases.holderAccountId)
    )
    .innerJoin(authUser, eq(authUser.id, customerAccounts.id))
    .where(
      and(
        eq(deliveries.renewalOn, input.renewalOn),
        isNotNull(authorizations.providerContractId),
        unlimitedRenewalIntentOpen,
        eligibleUnlimitedRenewalSource,
        eq(authUser.emailVerified, true),
        isNull(authUser.deletionRequestedAt),
        or(
          eq(deliveries.state, "pending"),
          and(
            eq(deliveries.state, "sending"),
            lte(deliveries.claimExpiresAt, now)
          )
        )
      )
    )
    .orderBy(asc(deliveries.renewalOn), asc(deliveries.createdAt))
    .limit(input.limit)
    .for("update", { of: deliveries, skipLocked: true });

  const claimed: ClaimedReminder[] = [];
  for (const row of rows) {
    const claimToken = crypto.randomUUID();
    yield* db
      .update(deliveries)
      .set({
        state: "sending",
        attemptCount: sql`${deliveries.attemptCount} + 1`,
        claimToken,
        claimExpiresAt: now.add({ minutes: claimLeaseMinutes }),
        lastFailureCode: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(deliveries.paymentAttemptId, row.paymentAttemptId),
          eq(deliveries.renewalOn, row.renewalOn)
        )
      );
    claimed.push({ ...row, claimToken });
  }
  return claimed;
});

const settleReminder = (
  db: WorkspaceDatabaseClient,
  reminder: ClaimedReminder,
  now: Temporal.Instant,
  sent: boolean
) =>
  db
    .update(deliveries)
    .set(
      sent
        ? {
            state: "sent",
            claimToken: null,
            claimExpiresAt: null,
            sentAt: now,
            lastFailureCode: null,
            updatedAt: now,
          }
        : {
            state: "pending",
            claimToken: null,
            claimExpiresAt: null,
            lastFailureCode: "provider_failed",
            updatedAt: now,
          }
    )
    .where(
      and(
        eq(deliveries.paymentAttemptId, reminder.paymentAttemptId),
        eq(deliveries.renewalOn, reminder.renewalOn),
        eq(deliveries.state, "sending"),
        eq(deliveries.claimToken, reminder.claimToken)
      )
    )
    .pipe(Effect.asVoid);

/** Enqueues and sends eligible seven-day reminders for the open release gate. */
export const runUnlimitedAutoRenewalReminders = Effect.fn(
  "runUnlimitedAutoRenewalReminders"
)(function* (input: {
  readonly now: Temporal.Instant;
  readonly limit: number;
}) {
  const { db, transaction } = yield* WorkspaceDatabase;
  const gate = yield* CoworkUnlimitedAutoRenewalReleaseGate;
  if (!(yield* gate.isOpen))
    return { outcome: "closed" as const, sent: 0, failed: 0 };

  const today = getCurrentWorkspaceDate(input.now);
  const renewalOn = plainDateStringSchema.make(
    today.add({ days: unlimitedAutoRenewalReminderLeadDays }).toString()
  );
  const origin = yield* workspaceCallbackOriginConfig;

  const claimed = yield* transaction(
    Effect.gen(function* () {
      yield* insertDueReminders(db, renewalOn);
      return yield* claimDueReminders(db, {
        now: input.now,
        renewalOn,
        limit: input.limit,
      });
    })
  );

  let sent = 0;
  let failed = 0;
  for (const reminder of claimed) {
    const locale = reminder.locale ?? reminder.purchaseLocale;
    const managementUrl = new URL(
      `/${encodeURIComponent(locale)}/account/passes`,
      origin
    ).toString();
    const sentSuccessfully = yield* sendUnlimitedAutoRenewalReminderEmail({
      orderId: reminder.orderId,
      paymentAttemptId: reminder.paymentAttemptId,
      renewalOn: reminder.renewalOn,
      amount: {
        value: reminder.amountValue,
        exponent: reminder.amountExponent,
        currency: reminder.currency,
      } satisfies Money,
      recipient: {
        email: reminder.email,
        ...(reminder.name.trim() !== "" && { name: reminder.name }),
      },
      locale,
      managementUrl,
    }).pipe(
      Effect.matchEffect({
        onFailure: () =>
          transaction(settleReminder(db, reminder, input.now, false)).pipe(
            Effect.as(false)
          ),
        onSuccess: () =>
          transaction(settleReminder(db, reminder, input.now, true)).pipe(
            Effect.as(true)
          ),
      })
    );

    if (sentSuccessfully) sent++;
    else failed++;
  }

  return { outcome: "processed" as const, sent, failed };
});
