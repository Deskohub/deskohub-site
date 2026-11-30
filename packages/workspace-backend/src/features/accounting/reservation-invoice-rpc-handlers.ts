import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  Caller,
  ReservationInvoiceRpcs,
  ReservationInvoiceUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import { getReservationAccessCookieName } from "../reservation/backend/reservation-access-cookie";
import { findWorkspaceReservationById } from "../reservation/backend/workspace-reservation-lookup";
import { AccountingDocumentSnapshots } from "./accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "./accounting-snapshot-key.service";
import { makeInvoiceReads } from "./invoice-reads";
import { getPostOrderContext } from "./post-order-invoice-context";

// The API reads invoice state. Invoice creation and resend run on Vercel.
export const ReservationInvoiceRpcHandlers = ReservationInvoiceRpcs.toLayer(
  Effect.gen(function* () {
    const snapshots = yield* AccountingDocumentSnapshots;
    const invoices = yield* makeInvoiceReads;
    return ReservationInvoiceRpcs.of({
      "ReservationInvoice.state": Effect.fnUntraced(
        function* ({ orderId: rawOrderId }) {
          const { cookie, locale } = yield* Caller;
          const orderId = yield* Schema.decodeEffect(
            workspaceReservationIdSchema
          )(rawOrderId);
          const prefix = `${getReservationAccessCookieName(orderId)}=`;
          const accessCookie = cookie
            ?.split("; ")
            .find((entry) => entry.startsWith(prefix))
            ?.slice(prefix.length);

          const { state } = yield* getPostOrderContext(
            { orderId, locale, accessCookie },
            {
              findReservation: findWorkspaceReservationById,
              findSnapshot: snapshots.find,
              findLiveInvoice: invoices.findLiveByPaymentAttemptId,
              findLatestInvoice: invoices.findLatestByReservationId,
            }
          );
          return state;
        },
        Effect.mapError(() => new ReservationInvoiceUnavailable())
      ),
    });
  })
).pipe(
  Layer.provide(AccountingDocumentSnapshots.Default),
  Layer.provide(AccountingSnapshotKeyService.Default)
);
