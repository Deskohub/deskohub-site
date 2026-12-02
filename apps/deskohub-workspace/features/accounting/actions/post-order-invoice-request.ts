import "server-only";

import type { managePostOrderInvoiceSchema } from "@deskohub/workspace-domain/features/accounting/post-order-invoice";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Effect, type Layer } from "effect";
import { ReservationInvoiceService } from "@/features/accounting/backend/reservation-invoice.service";
import { readReservationAccessCookie } from "@/features/reservation/backend/reservation-access-cookie";
import { BotProtectionService } from "@/shared/backend/bot-protection/bot-protection.service";
import { getRequestCookies } from "@/shared/backend/utils/request-cookies";
import { getRequestHeaders } from "@/shared/backend/utils/request-headers";
import { customerAgentNames } from "@/shared/bot-protection/customer-agents";
import { protectedReservationReadsBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";

type PostOrderInvoiceRequest = StandardSchemaV1.InferOutput<
  typeof managePostOrderInvoiceSchema
>;

/** Creates or resends the invoice with the website's own invoice service. */
const managePostOrderInvoiceLocally = Effect.fnUntraced(function* (
  input: PostOrderInvoiceRequest
) {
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

/**
 * Creates or resends a paid reservation's invoice for its access holder,
 * locally over `localInvoices` or through the Workspace backend, which reads
 * the reservation access cookie this request forwards.
 */
export const processPostOrderInvoiceRequest = Effect.fn(
  "processPostOrderInvoiceRequest"
)(function* (
  input: PostOrderInvoiceRequest,
  localInvoices: Layer.Layer<
    ReservationInvoiceService,
    never
  > = ReservationInvoiceService.Live
) {
  const botProtection = yield* BotProtectionService;
  // Invoice: part of the customer's own purchase, so verified customer
  // agents may request it; the reservation access cookie still applies.
  yield* botProtection.verifyHuman({
    verificationFailurePolicy: "deny",
    verifiedBots: { allow: customerAgentNames },
    callSite: "accounting.manage-post-order-invoice",
  });
  const { transport, preview } = yield* protectedReservationReadsBackend;
  if (transport === "local") {
    return yield* managePostOrderInvoiceLocally(input).pipe(
      Effect.provide(localInvoices)
    );
  }
  const headers = yield* getRequestHeaders;
  return yield* withWorkspaceRpcClient(
    RequestCaller.protectedReservation(headers, input.locale),
    preview,
    (client) =>
      client.manageReservationInvoice(
        input.operation === "create"
          ? {
              operation: "create",
              orderId: input.orderId,
              address: input.address,
            }
          : { operation: "resend", orderId: input.orderId }
      ),
    "protected-reservation"
  );
});
