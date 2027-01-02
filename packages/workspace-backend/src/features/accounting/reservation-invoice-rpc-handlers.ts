import { postOrderInvoiceAddressFormSchema } from "@deskohub/workspace-domain/features/accounting/post-order-invoice";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  Caller,
  RequireReservationInvoiceHost,
  type ReservationInvoiceManageRequest,
  ReservationInvoiceRpcs,
  ReservationInvoiceUnavailable,
} from "@deskohub/workspace-rpc";
import { Data, Effect, Layer, Option, Schema } from "effect";
import {
  answerFailure,
  answerUnavailable,
} from "../../shared/answer-unavailable";
import {
  onPaymentHost,
  paymentHostConfiguration,
} from "../checkout/checkout-payment-lookup";
import { callerAccessCookie } from "../reservation/backend/caller-access-cookie";
import {
  findWorkspaceReservationById,
  isWorkspaceBookingRunning,
  isWorkspaceReservationWithdrawn,
} from "../reservation/backend/workspace-reservation-lookup";
import { AccountingDocumentSnapshots } from "./accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "./accounting-snapshot-key.service";
import {
  isPostOrderInvoiceRefusal,
  ReservationInvoiceService,
} from "./backend/reservation-invoice.service";
import { makeInvoiceReads } from "./invoice-reads";
import { getPostOrderContext } from "./post-order-invoice-context";

/** The caller's reservation access for `rawOrderId`, read from its cookies. */
const callerReservationAccess = Effect.fnUntraced(function* (
  rawOrderId: string
) {
  const { locale } = yield* Caller;
  const orderId = yield* Schema.decodeEffect(workspaceReservationIdSchema)(
    rawOrderId
  );
  const accessCookie = yield* callerAccessCookie(orderId);
  return { orderId, locale, accessCookie };
});

/** The caller sent a buyer address that isn't one. */
class InvoiceAddressInvalid extends Data.TaggedError("InvoiceAddressInvalid") {}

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
      const form = Schema.decodeUnknownOption(
        postOrderInvoiceAddressFormSchema
      )({ address: request.address });
      if (Option.isNone(form)) return yield* new InvoiceAddressInvalid();
      const { address } = form.value;
      return yield* service.createPostOrderInvoice({ ...access, address });
    },
    Effect.provide(management),
    (resolve) => onPaymentHost(() => resolve),
    answerUnavailable(
      () => new ReservationInvoiceUnavailable(),
      (failure) =>
        failure instanceof InvoiceAddressInvalid ||
        isPostOrderInvoiceRefusal(failure)
          ? new ReservationInvoiceUnavailable()
          : undefined
    )
  );

const reservationInvoiceHost = Layer.succeed(
  RequireReservationInvoiceHost,
  (call) =>
    paymentHostConfiguration.pipe(
      answerFailure(() => new ReservationInvoiceUnavailable()),
      Effect.flatMap((configuration) =>
        configuration === undefined
          ? call
          : call.pipe(Effect.provide(configuration))
      )
    )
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
              isWithdrawn: isWorkspaceReservationWithdrawn,
              findSnapshot: snapshots.find,
              findLiveInvoice: invoices.findLiveByPaymentAttemptId,
              findLatestInvoice: invoices.findLatestByReservationId,
            }
          );
          return state;
        },
        answerFailure(() => new ReservationInvoiceUnavailable())
      ),
      "ReservationInvoice.manage": manageReservationInvoiceOver(
        ReservationInvoiceService.LiveOverDatabase
      ),
    });
  })
).pipe(
  Layer.provide(AccountingDocumentSnapshots.Default),
  Layer.provide(AccountingSnapshotKeyService.Default),
  Layer.merge(reservationInvoiceHost)
);
