import { postOrderInvoiceAddressFormSchema } from "@deskohub/workspace-domain/features/accounting/post-order-invoice";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  Caller,
  type ReservationInvoiceManageRequest,
  ReservationInvoiceRpcs,
  ReservationInvoiceUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import { getReservationAccessCookieName } from "../reservation/backend/reservation-access-cookie";
import {
  findWorkspaceReservationById,
  isWorkspaceBookingRunning,
} from "../reservation/backend/workspace-reservation-lookup";
import { AccountingDocumentSnapshots } from "./accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "./accounting-snapshot-key.service";
import { ReservationInvoiceService } from "./backend/reservation-invoice.service";
import { makeInvoiceReads } from "./invoice-reads";
import { getPostOrderContext } from "./post-order-invoice-context";

/** The caller's reservation access for `rawOrderId`, read from its cookies. */
const callerReservationAccess = Effect.fnUntraced(function* (
  rawOrderId: string
) {
  const { cookie, locale } = yield* Caller;
  const orderId = yield* Schema.decodeEffect(workspaceReservationIdSchema)(
    rawOrderId
  );
  const prefix = `${getReservationAccessCookieName(orderId)}=`;
  const accessCookie = cookie
    ?.split("; ")
    .find((entry) => entry.startsWith(prefix))
    ?.slice(prefix.length);
  return { orderId, locale, accessCookie };
});

/**
 * Creates or resends the caller's reservation invoice over `management`,
 * built per call so a process without its storage, Dotypos or email
 * configuration still starts and answers it as unavailable.
 */
export const manageReservationInvoiceOver = <E, R>(
  management: Layer.Layer<ReservationInvoiceService, E, R>
) =>
  Effect.fnUntraced(
    function* (request: typeof ReservationInvoiceManageRequest.Type) {
      const access = yield* callerReservationAccess(request.orderId);
      const service = yield* ReservationInvoiceService;
      if (request.operation === "resend") {
        yield* service.resendPostOrderInvoice(access);
        return { status: "resent" as const };
      }
      const { address } = yield* Schema.decodeUnknownEffect(
        postOrderInvoiceAddressFormSchema
      )({ address: request.address });
      return yield* service.createPostOrderInvoice({ ...access, address });
    },
    Effect.provide(management),
    Effect.tapCause((cause) =>
      Effect.logWarning("Post-order invoice could not be managed", cause)
    ),
    Effect.mapError(() => new ReservationInvoiceUnavailable()),
    Effect.catchDefect(() => Effect.fail(new ReservationInvoiceUnavailable()))
  );

/** The API reads invoice state and creates or resends the invoice. */
export const ReservationInvoiceRpcHandlers = ReservationInvoiceRpcs.toLayer(
  Effect.gen(function* () {
    const snapshots = yield* AccountingDocumentSnapshots;
    const invoices = yield* makeInvoiceReads;
    return ReservationInvoiceRpcs.of({
      "ReservationInvoice.state": Effect.fnUntraced(
        function* ({ orderId }) {
          const { state } = yield* getPostOrderContext(
            yield* callerReservationAccess(orderId),
            {
              findReservation: findWorkspaceReservationById,
              isBookingRunning: isWorkspaceBookingRunning,
              findSnapshot: snapshots.find,
              findLiveInvoice: invoices.findLiveByPaymentAttemptId,
              findLatestInvoice: invoices.findLatestByReservationId,
            }
          );
          return state;
        },
        Effect.mapError(() => new ReservationInvoiceUnavailable())
      ),
      "ReservationInvoice.manage": manageReservationInvoiceOver(
        ReservationInvoiceService.LiveOverDatabase
      ),
    });
  })
).pipe(
  Layer.provide(AccountingDocumentSnapshots.Default),
  Layer.provide(AccountingSnapshotKeyService.Default)
);
