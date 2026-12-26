import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { Effect } from "effect";
import { logStandingOutage } from "../../account/backend/account-outage";
import { CurrentCustomerAccount } from "../../account/backend/current-customer-account";
import { CustomerAccountSections } from "../../account/backend/customer-account-sections";
import { CoworkPassesReleaseGate } from "./cowork-passes-release-gate";
import { queueEntryPackGiftResend } from "./entry-pack-gift";

/**
 * Queues the gift invitation again for the signed-in buyer. A review
 * account or a session without an account standing never resends. The
 * caller checks the Cowork Passes release first.
 */
export const queueCurrentBuyerGiftResend = Effect.fn(
  "queueCurrentBuyerGiftResend"
)(function* (orderId: OrderId) {
  const account = yield* CurrentCustomerAccount;
  const standing = yield* account.peek;
  if (
    (standing.kind !== "linked" && standing.kind !== "unlinked") ||
    standing.reviewMarker !== "absent"
  ) {
    yield* logStandingOutage(standing);
    return "unavailable" as const;
  }
  const { accountId } = standing.session;
  const sections = yield* CustomerAccountSections;
  const queued = yield* sections.withActiveAccount(
    accountId,
    queueEntryPackGiftResend(orderId, accountId),
    { passPurchaseOrderId: orderId }
  );
  return queued ? ("queued" as const) : ("unavailable" as const);
});

/** Resends the gift invitation while the Cowork Passes release is open. */
export const requestEntryPackGiftResend = Effect.fn(
  "requestEntryPackGiftResend"
)(function* (orderId: OrderId) {
  const gate = yield* CoworkPassesReleaseGate;
  if (!(yield* gate.isOpen)) return "unavailable" as const;
  return yield* queueCurrentBuyerGiftResend(orderId);
});
