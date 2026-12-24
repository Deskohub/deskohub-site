import { unlimitedPassCheckoutPath } from "@deskohub/workspace-domain/features/passes/routes";
import { Effect } from "effect";
import type { UnlimitedRenewalFailureOutcome } from "../../../emails/unlimited-renewal-failure";
import { workspaceCallbackOriginConfig } from "../../../shared/deployment/workspace-url.config";
import { sendUnlimitedPassNotRenewedEmail } from "./unlimited-pass-not-renewed-email";
import { sendUnlimitedRenewalFailureEmail } from "./unlimited-renewal-failure-email";
import {
  deliverRenewalNotices,
  type RenewalNotice,
} from "./unlimited-renewal-notices";

const outcomeOf = ({
  endReason,
  problem,
}: RenewalNotice): UnlimitedRenewalFailureOutcome => {
  if (endReason === "payment-failed") return "payment-failed";
  return problem === "refunded" ? "refunded" : "not-charged";
};

/** Tells customers, and staff where Workspace is the cause, of renewals that didn't happen. */
export const runUnlimitedRenewalFailureNotices = Effect.fn(
  "runUnlimitedRenewalFailureNotices"
)(function* (input: {
  readonly now: Temporal.Instant;
  readonly limit: number;
}) {
  const origin = yield* workspaceCallbackOriginConfig;
  const customers = yield* deliverRenewalNotices({
    ...input,
    kind: "customer-not-renewed",
    send: (notice) =>
      sendUnlimitedRenewalFailureEmail({
        orderId: notice.passId,
        agreementId: notice.agreementId,
        outcome: outcomeOf(notice),
        renewalOn: notice.renewalOn,
        amount: notice.amount,
        recipient: notice.recipient,
        locale: notice.locale,
        checkoutUrl: new URL(
          `/${notice.locale}${unlimitedPassCheckoutPath}`,
          origin
        ).toString(),
      }),
  });
  const staff = yield* deliverRenewalNotices({
    ...input,
    kind: "staff-not-renewed",
    send: sendUnlimitedPassNotRenewedEmail,
  });
  return {
    outcome: "processed" as const,
    sent: customers.sent + staff.sent,
    failed: customers.failed + staff.failed,
  };
});
