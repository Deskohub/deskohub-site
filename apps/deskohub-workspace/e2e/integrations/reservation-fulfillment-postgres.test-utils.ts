import "@/shared/polyfills/temporal";

import { mock } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  DotyposService,
} from "@deskohub/dotypos";
import type { EmailDeliveryId } from "@deskohub/email";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer } from "effect";
import {
  CustomerEmailLocaleService,
  ReservationAuthorDirectory,
} from "@/features/account";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { ReservationInvoiceService } from "@/features/accounting/backend/reservation-invoice.service";
import { recordCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import { FulfillmentLedger } from "@/features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { ReservationFulfillment } from "@/features/checkout/backend/fulfillment/reservation-fulfillment.service";
import { WorkspaceReservationEmailService } from "@/features/checkout/backend/fulfillment/workspace-reservation-email.service";
import { WorkspaceCheckoutAccessCodeService } from "@/features/checkout/backend/reservation/access-code.service";
import { WorkspaceReservationService } from "@/features/reservation/backend/workspace-reservation.service";
import { workspaceReservationDetailsFixture } from "@/features/reservation/backend/workspace-reservation.test-utils";
import type { WorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";

const reservedFrom = Temporal.Instant.from("2026-01-01T12:00:00.000Z");

/**
 * The fulfillment module over the real ledger and reservation repository
 * on Postgres. `sendCustomerConfirmation` is the provider's acceptance of
 * the customer email, and `whileIssuingCode` runs before the access code
 * is issued; Dotypos and the author stay out of the way.
 */
export const makeFulfillmentOnPostgres =
  (testDatabase: Pick<WorkspacePostgresTestDatabase, "layer">) =>
  (
    sendCustomerConfirmation: () => Effect.Effect<EmailDeliveryId>,
    whileIssuingCode: Effect.Effect<unknown> = Effect.void
  ) => {
    const resolveCustomerAccessCode = mock(
      ({
        reservedFrom,
        reservedUntil,
      }: {
        readonly reservedFrom: Temporal.Instant;
        readonly reservedUntil: Temporal.Instant;
      }) =>
        whileIssuingCode.pipe(
          Effect.as({
            code: "access-code",
            accessStartsAt: reservedFrom,
            accessEndsAt: reservedUntil,
          })
        )
    );
    const analytics = recordCheckoutAnalytics();
    const issueAfterFulfillment = mock(() => Effect.void);
    const layer = ReservationFulfillment.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          FulfillmentLedger.Default,
          WorkspaceReservationRepository.Default,
          analytics.layer,
          Layer.mock(ReservationInvoiceService, { issueAfterFulfillment }),
          Layer.mock(WorkspaceReservationService, {
            getReservation: (id) =>
              Effect.succeed(
                workspaceReservationDetailsFixture({
                  id,
                  dotyposReservationId: DotyposReservationIdSchema.make(
                    "dotypos-reservation-id"
                  ),
                  dotyposCustomerId: DotyposCustomerIdSchema.make(
                    "dotypos-customer-id"
                  ),
                  reservationDetails: {
                    kind: "cowork",
                    entryTier: "basic",
                    coffee: false,
                  },
                  reservedFrom,
                  reservedUntil: reservedFrom.add({ hours: 2 }),
                  locale: "cs-CZ",
                })
              ),
          }),
          Layer.mock(WorkspaceCheckoutAccessCodeService, {
            resolveCustomerAccessCode,
          }),
          Layer.mock(CustomerEmailLocaleService, {
            byDotyposCustomer: () => Effect.succeed({ kind: "guest" }),
          }),
          Layer.mock(ReservationAuthorDirectory, {
            describe: () => Effect.succeed(new Map<CustomerAccountId, never>()),
          }),
          Layer.mock(WorkspaceReservationEmailService, {
            sendPaidReservationEmails: sendCustomerConfirmation,
          }),
          Layer.mock(DotyposService, {})
        ).pipe(Layer.provideMerge(testDatabase.layer))
      )
    );
    const use = <A, E>(
      operation: (
        fulfillment: typeof ReservationFulfillment.Service
      ) => Effect.Effect<A, E>
    ) =>
      Effect.runPromiseExit(
        Effect.gen(function* () {
          return yield* operation(yield* ReservationFulfillment);
        }).pipe(Effect.provide(layer))
      );
    const fulfilledEvents = () =>
      analytics.messages.filter(
        (message) => message.event === "reservation fulfilled"
      );
    return {
      use,
      fulfilledEvents,
      issueAfterFulfillment,
      resolveCustomerAccessCode,
    };
  };
