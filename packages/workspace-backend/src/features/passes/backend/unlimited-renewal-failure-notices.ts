import { unlimitedPassCheckoutPath } from "@deskohub/workspace-domain/features/passes/routes";
import { Effect, Struct } from "effect";
import type { UnlimitedRenewalNoticeKind } from "../../../db/schema";
import type { UnlimitedPassNotRenewedReason } from "../../../emails/unlimited-pass-not-renewed";
import type { UnlimitedRenewalFailureOutcome } from "../../../emails/unlimited-renewal-failure";
import { workspaceCallbackOriginConfig } from "../../../shared/deployment/workspace-url.config";
import { sendUnlimitedPassNotRenewedEmail } from "./unlimited-pass-not-renewed-email";
import { sendUnlimitedRenewalFailureEmail } from "./unlimited-renewal-failure-email";
import {
  deliverRenewalNotices,
  type RenewalNotice,
} from "./unlimited-renewal-notices";

const customerOutcomes = {
  "customer-not-renewed": ({ chargedOrderId }) =>
    chargedOrderId ? "payment-failed" : "not-charged",
  "customer-unconfirmed": () => "unconfirmed",
  "customer-refund": () => "refund",
} satisfies Partial<
  Record<
    UnlimitedRenewalNoticeKind,
    (notice: RenewalNotice) => UnlimitedRenewalFailureOutcome
  >
>;

const staffReasons = {
  "staff-not-renewed": ({ problem }) => problem ?? "other",
  "staff-unconfirmed": () => "payment-unconfirmed",
  "staff-refund": () => "refund-due",
} satisfies Partial<
  Record<
    UnlimitedRenewalNoticeKind,
    (notice: RenewalNotice) => UnlimitedPassNotRenewedReason
  >
>;

/** Tells customers, and staff where they have something to do, of renewals that gave no pass. */
export const runUnlimitedRenewalFailureNotices = Effect.fn(
  "runUnlimitedRenewalFailureNotices"
)(function* (input: {
  readonly now: Temporal.Instant;
  readonly limit: number;
}) {
  const origin = yield* workspaceCallbackOriginConfig;
  const customers = yield* Effect.forEach(
    Struct.keys(customerOutcomes),
    (kind) =>
      deliverRenewalNotices({
        ...input,
        kind,
        send: (notice) =>
          sendUnlimitedRenewalFailureEmail({
            orderId: notice.passId,
            agreementId: notice.agreementId,
            outcome: customerOutcomes[kind](notice),
            renewalOn: notice.renewalOn,
            amount: notice.amount,
            recipient: notice.recipient,
            locale: notice.locale,
            checkoutUrl: new URL(
              `/${notice.locale}${unlimitedPassCheckoutPath}`,
              origin
            ).toString(),
          }),
      })
  );
  const staff = yield* Effect.forEach(Struct.keys(staffReasons), (kind) =>
    deliverRenewalNotices({
      ...input,
      kind,
      send: (notice) =>
        sendUnlimitedPassNotRenewedEmail(notice, staffReasons[kind](notice)),
    })
  );
  const delivered = [...customers, ...staff];
  return {
    outcome: "processed" as const,
    sent: delivered.reduce((total, { sent }) => total + sent, 0),
    failed: delivered.reduce((total, { failed }) => total + failed, 0),
  };
});
