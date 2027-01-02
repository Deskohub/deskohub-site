import { unlimitedAutoRenewalReminderLeadDays } from "@deskohub/workspace-domain/features/passes/unlimited-auto-renewal-reminder";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  unlimitedRenewalAgreements as agreements,
  unlimitedRenewalNotices as notices,
} from "../../../db/schema";
import { workspaceCallbackOriginConfig } from "../../../shared/deployment/workspace-url.config";
import { CoworkUnlimitedAutoRenewalReleaseGate } from "./cowork-unlimited-auto-renewal-release-gate";
import { sendUnlimitedAutoRenewalReminderEmail } from "./unlimited-auto-renewal-reminder-email";
import {
  isRenewablePass,
  isRenewalAgreementOpen,
  selectRenewingPasses,
} from "./unlimited-auto-renewals";
import { deliverRenewalNotices } from "./unlimited-renewal-notices";

/** Enqueues and sends eligible seven-day reminders for the open release gate. */
export const runUnlimitedAutoRenewalReminders = Effect.fn(
  "runUnlimitedAutoRenewalReminders"
)(function* (input: {
  readonly now: Temporal.Instant;
  readonly limit: number;
}) {
  const { db } = yield* WorkspaceDatabase;
  const gate = yield* CoworkUnlimitedAutoRenewalReleaseGate;
  if (!(yield* gate.isOpen))
    return { outcome: "closed" as const, sent: 0, failed: 0 };

  const renewalOn = plainDateStringSchema.make(
    getCurrentWorkspaceDate(input.now)
      .add({ days: unlimitedAutoRenewalReminderLeadDays })
      .toString()
  );
  const origin = yield* workspaceCallbackOriginConfig;

  const renewing = yield* selectRenewingPasses(db).where(
    and(
      eq(agreements.nextRenewalOn, renewalOn),
      isRenewalAgreementOpen,
      isRenewablePass
    )
  );
  if (renewing.length > 0) {
    yield* db
      .insert(notices)
      .values(
        renewing.map(({ agreement }) => ({
          agreementId: agreement.id,
          kind: "reminder" as const,
          renewalOn,
        }))
      )
      .onConflictDoNothing();
  }

  const delivered = yield* deliverRenewalNotices({
    ...input,
    kind: "reminder",
    only: and(
      eq(notices.renewalOn, renewalOn),
      eq(agreements.nextRenewalOn, renewalOn),
      isRenewalAgreementOpen
    ),
    send: (notice) =>
      sendUnlimitedAutoRenewalReminderEmail({
        orderId: notice.passId,
        paymentAttemptId: notice.acceptedAttemptId,
        renewalOn: notice.renewalOn,
        amount: notice.amount,
        recipient: notice.recipient,
        locale: notice.locale,
        managementUrl: new URL(
          `/${encodeURIComponent(notice.locale)}/account/passes`,
          origin
        ).toString(),
      }),
  });
  return { outcome: "processed" as const, ...delivered };
});
