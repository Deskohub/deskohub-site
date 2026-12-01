import "server-only";

import type { managePostOrderInvoiceSchema } from "@deskohub/workspace-domain/features/accounting/post-order-invoice";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Effect } from "effect";
import { ReservationInvoiceService } from "@/features/accounting/backend/reservation-invoice.service";
import { readReservationAccessCookie } from "@/features/reservation/backend/reservation-access-cookie";
import { BotProtectionService } from "@/shared/backend/bot-protection/bot-protection.service";
import { getRequestCookies } from "@/shared/backend/utils/request-cookies";
import { customerAgentNames } from "@/shared/bot-protection/customer-agents";

type PostOrderInvoiceRequest = StandardSchemaV1.InferOutput<
  typeof managePostOrderInvoiceSchema
>;

/** Creates or resends a paid reservation's invoice for its access holder. */
export const processPostOrderInvoiceRequest = Effect.fn(
  "processPostOrderInvoiceRequest"
)(function* (input: PostOrderInvoiceRequest) {
  const botProtection = yield* BotProtectionService;
  // Invoice: part of the customer's own purchase, so verified customer
  // agents may request it; the reservation access cookie still applies.
  yield* botProtection.verifyHuman({
    verificationFailurePolicy: "deny",
    verifiedBots: { allow: customerAgentNames },
    callSite: "accounting.manage-post-order-invoice",
  });
  const service = yield* ReservationInvoiceService;
  const access = {
    orderId: input.orderId,
    locale: input.locale,
    accessCookie: readReservationAccessCookie(
      yield* getRequestCookies,
      input.orderId
    ),
  };
  if (input.operation === "resend") {
    yield* service.resendPostOrderInvoice(access);
    return { status: "resent" as const };
  }
  return yield* service.createPostOrderInvoice({
    ...access,
    address: input.address,
  });
});
