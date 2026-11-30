import "server-only";

import { queueCurrentBuyerGiftResend } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-gift-resend";
import { Effect } from "effect";
import type { OrderId } from "@/features/order";
import { CoworkPassesReleaseGate } from "./cowork-passes-release-gate";

export const requestEntryPackGiftResend = Effect.fn(
  "requestEntryPackGiftResend"
)(function* (orderId: OrderId) {
  const gate = yield* CoworkPassesReleaseGate;
  if (!(yield* gate.isOpen)) return "unavailable" as const;
  return yield* queueCurrentBuyerGiftResend(orderId);
});
