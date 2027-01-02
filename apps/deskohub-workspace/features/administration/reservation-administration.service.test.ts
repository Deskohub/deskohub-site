import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import {
  DotyposReservationIdSchema,
  DotyposReservationSchema,
  DotyposService,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { EmailServiceError } from "@deskohub/email/backend/service";
import { testEmailAddress } from "@deskohub/test-email";
import { rowValues } from "@deskohub/workspace-backend/db/recording-database.test-utils";
import { passEntryClaims } from "@deskohub/workspace-backend/db/schema/pass-entry-claims";
import type {
  ClaimedReservation,
  WorkspaceReservation,
} from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect, Layer, Schema } from "effect";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { orderIdSchema } from "@/features/order";
import {
  type WorkspaceReservationDetails,
  WorkspaceReservationDetailsError,
} from "@/features/reservation/backend/workspace-reservation.service";
import {
  workspaceReservationDetailsFixture,
  workspaceReservationFixture,
} from "@/features/reservation/backend/workspace-reservation.test-utils";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { makeRecordingWorkspaceDatabase } from "@/shared/testing/workspace-recording-database.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";

const testActor = {
  source: "admin-ui",
  administrator: {
    accountId: customerAccountIdSchema.make("account-test"),
    email: testEmailAddress("reservation-admin"),
  },
} as const;

const queryError = (message: string) =>
  new EffectDrizzleQueryError({
    query: "select",
    params: [],
    cause: new Error(message),
  });

const detailsError = (message: string) =>
  new WorkspaceReservationDetailsError({
    reservationId: workspaceReservationIdSchema.make("reservation-refusal"),
    errorCode: "dotypos_reservation_load_failed",
    message,
  });

const dotyposError = (
  operation: DotyposUnavailable["operation"] = "cancelReservation"
) => new DotyposUnavailable({ operation, reason: "server" });

const emailError = (message: string) =>
  new EmailServiceError(message, undefined, undefined, {
    failureKind: "provider",
  });

/** The claim's row; the fixtures don't move it to `cancelling`. */
const claimedFrom = (
  reservation: WorkspaceReservation
): ClaimedReservation => ({
  ...reservation,
  stateBeforeClaim: reservation.reservationState,
});

/** The invoice side of a cancellation for reservations without an invoice. */
const invoiceCancellationFakes = async (
  answer?: Parameters<typeof makeRecordingWorkspaceDatabase>[0]
) => {
  const { InvoiceCancellationService } = await import(
    "@/features/accounting/backend/invoice-cancellation.service"
  );
  const { ReservationInvoiceService } = await import(
    "@/features/accounting/backend/reservation-invoice.service"
  );
  const { PaidFulfillmentQueueService } = await import(
    "@/features/checkout/backend/fulfillment/paid-fulfillment-queue.service"
  );
  return Layer.mergeAll(
    (await makeRecordingWorkspaceDatabase(answer)).layer,
    Layer.mock(InvoiceCancellationService, {
      planForReservation: () => Effect.succeed(null),
      recordForReservation: () => Effect.succeed(null),
    }),
    // What only a restore's replacement invoice uses.
    Layer.mock(ReservationInvoiceService, {}),
    Layer.mock(PaidFulfillmentQueueService, {})
  );
};

test("operator cancellation cancels Dotypos, records the result, and optionally emails", async () => {
  const { WorkspaceReservationEmailService } = await import(
    "@/features/checkout/backend/fulfillment/workspace-reservation-email.service"
  );
  const { WorkspaceReservationRepository } = await import(
    "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
  );
  const { WorkspaceReservationService } = await import(
    "@/features/reservation/backend/workspace-reservation.service"
  );
  const { ReservationAdministrationService } = await import(
    "./reservation-administration.service"
  );
  const { ReservationRestorationService } = await import(
    "./reservation-restoration.service"
  );
  const id = Schema.decodeUnknownSync(workspaceReservationIdSchema)(
    "reservation-test"
  );
  const current = workspaceReservationFixture({
    id,
    dotyposReservationId: DotyposReservationIdSchema.make("dotypos-test"),
    fulfillmentState: "fulfilled",
    reservationState: "confirmed",
    updatedAt: Temporal.Now.instant(),
  });
  const details = workspaceReservationDetailsFixture({
    id,
    dotyposReservationId: DotyposReservationIdSchema.make("dotypos-test"),
    providerStatus: "CONFIRMED",
  });
  const cancelReservation = mock(() => Effect.void);
  const claimRequestedCancellation = mock(() =>
    Effect.succeed(claimedFrom(current))
  );
  const completeRequestedCancellation = mock(
    (_input: { readonly cancelledAt: Temporal.Instant }) => Effect.void
  );
  // The booking was paid with the last entry of a pack.
  const passId = orderIdSchema.make(crypto.randomUUID());
  const answerWithReturnedEntry = (sql: string) => {
    if (sql.startsWith("select") && sql.includes('from "pass_entry_claims"')) {
      return [
        rowValues(passEntryClaims, {
          reservationId: id,
          passId,
          status: "consumed",
          date: plainDateStringSchema.make("2099-06-01"),
        }),
      ];
    }
    if (sql.startsWith("select") && sql.includes('from "pass_purchases"')) {
      return [["depleted", "2099-02-01"]];
    }
    return sql.startsWith('update "pass_entry_claims"') &&
      sql.includes("returning")
      ? [[id]]
      : [];
  };
  const sendCancellationEmail = mock(() => Effect.void);
  const recordCancellationEmailSent = mock(() => Effect.succeed(true));

  const result = await Effect.gen(function* () {
    const service = yield* ReservationAdministrationService;
    return yield* service.cancel({
      actor: testActor,
      reservationId: id,
      sendCancellationEmail: true,
    });
  }).pipe(
    Effect.provide(
      ReservationAdministrationService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            await invoiceCancellationFakes(answerWithReturnedEntry),
            Layer.mock(ReservationRestorationService, {}),
            Layer.mock(DotyposService, { cancelReservation }),
            Layer.mock(WorkspaceReservationEmailService, {
              sendCancellationEmail,
            }),
            Layer.mock(WorkspaceReservationRepository, {
              claimRequestedCancellation,
              findById: () => Effect.succeed(current),
              markRequestedCancellationFailed: () => Effect.void,
              completeRequestedCancellation,
              recordCancellationEmailSent,
            }),
            Layer.mock(WorkspaceReservationService, {
              getReservation: () => Effect.succeed(details),
            })
          )
        )
      )
    ),
    Effect.runPromise
  );

  expect(result).toEqual({
    outcome: "cancelled",
    email: "sent",
    invoice: null,
  });
  expect(cancelReservation).toHaveBeenCalledWith("dotypos-test");
  expect(completeRequestedCancellation).toHaveBeenCalledWith({
    id,
    cancelledAt: expect.any(Temporal.Instant),
    claimedAt: current.updatedAt,
    failureCode: null,
  });
  expect(claimRequestedCancellation).toHaveBeenCalledWith({
    cause: "operator",
    expectedDotyposReservationId: details.dotyposReservationId,
    id,
    staleCancellingBefore: expect.any(Temporal.Instant),
  });
  expect(sendCancellationEmail).toHaveBeenCalledWith({
    reservation: details,
    cancelledAt: completeRequestedCancellation.mock.calls[0]?.[0].cancelledAt,
    returnedEntry: { validUntil: plainDateStringSchema.make("2099-02-01") },
    refund: { kind: "follow-up" },
  });
  expect(recordCancellationEmailSent).toHaveBeenCalledWith({
    id,
    cancelledAt: completeRequestedCancellation.mock.calls[0]?.[0].cancelledAt,
    sentAt: expect.any(Temporal.Instant),
  });
});

/** Cancels a confirmed reservation, recording in order when its cancellation email went out and when it was stamped as sent. */
const cancelAndEmail = async ({
  send,
  sendCancellationEmail = () => Effect.void,
  recordCancellationEmailSent = () => Effect.succeed(true),
}: {
  readonly send: boolean;
  readonly sendCancellationEmail?: () => Effect.Effect<void, EmailServiceError>;
  readonly recordCancellationEmailSent?: () => Effect.Effect<
    boolean,
    EffectDrizzleQueryError
  >;
}) => {
  const { WorkspaceReservationEmailService } = await import(
    "@/features/checkout/backend/fulfillment/workspace-reservation-email.service"
  );
  const { WorkspaceReservationRepository } = await import(
    "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
  );
  const { WorkspaceReservationService } = await import(
    "@/features/reservation/backend/workspace-reservation.service"
  );
  const { ReservationAdministrationService } = await import(
    "./reservation-administration.service"
  );
  const { ReservationRestorationService } = await import(
    "./reservation-restoration.service"
  );
  const id = workspaceReservationIdSchema.make("reservation-email-stamp");
  const current = workspaceReservationFixture({
    id,
    dotyposReservationId: DotyposReservationIdSchema.make(
      "dotypos-email-stamp"
    ),
    fulfillmentState: "fulfilled",
    reservationState: "confirmed",
    updatedAt: Temporal.Now.instant(),
  });
  const order: ("sent" | "stamped")[] = [];
  const stamp = mock(() =>
    Effect.sync(() => order.push("stamped")).pipe(
      Effect.andThen(recordCancellationEmailSent)
    )
  );
  const sendAndRecord = () =>
    sendCancellationEmail().pipe(
      Effect.tap(() => Effect.sync(() => order.push("sent")))
    );

  const result = await Effect.gen(function* () {
    const service = yield* ReservationAdministrationService;
    return yield* service.cancel({
      actor: testActor,
      reservationId: id,
      sendCancellationEmail: send,
    });
  }).pipe(
    Effect.provide(
      ReservationAdministrationService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            await invoiceCancellationFakes(),
            Layer.mock(ReservationRestorationService, {}),
            Layer.mock(DotyposService, {
              cancelReservation: () => Effect.void,
            }),
            Layer.mock(WorkspaceReservationEmailService, {
              sendCancellationEmail: sendAndRecord,
            }),
            Layer.mock(WorkspaceReservationRepository, {
              claimRequestedCancellation: () =>
                Effect.succeed(claimedFrom(current)),
              findById: () => Effect.succeed(current),
              markRequestedCancellationFailed: () => Effect.void,
              completeRequestedCancellation: () => Effect.void,
              recordCancellationEmailSent: stamp,
            }),
            Layer.mock(WorkspaceReservationService, {
              getReservation: () =>
                Effect.succeed(
                  workspaceReservationDetailsFixture({
                    id,
                    providerStatus: "CONFIRMED",
                  })
                ),
            })
          )
        )
      )
    ),
    Effect.runPromise
  );
  return { email: result.email, order };
};

test("stamps the cancellation email only after it was sent, and a failed stamp keeps it sent", async () => {
  expect(
    await Promise.all([
      cancelAndEmail({ send: true }),
      cancelAndEmail({
        send: true,
        recordCancellationEmailSent: () => Effect.succeed(false),
      }),
      cancelAndEmail({
        send: true,
        recordCancellationEmailSent: () =>
          Effect.fail(queryError("database down")),
      }),
      cancelAndEmail({
        send: true,
        sendCancellationEmail: () => Effect.fail(emailError("Resend down")),
      }),
      cancelAndEmail({ send: false }),
    ])
  ).toEqual([
    { email: "sent", order: ["sent", "stamped"] },
    { email: "sent", order: ["sent", "stamped"] },
    { email: "sent", order: ["sent", "stamped"] },
    { email: "failed", order: [] },
    { email: "not_requested", order: [] },
  ]);
});

test("forced operator cancellation terminalizes a pending payment before cancelling", async () => {
  const { WorkspaceReservationEmailService } = await import(
    "@/features/checkout/backend/fulfillment/workspace-reservation-email.service"
  );
  const { WorkspaceReservationRepository } = await import(
    "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
  );
  const { WorkspaceReservationService } = await import(
    "@/features/reservation/backend/workspace-reservation.service"
  );
  const { ReservationAdministrationService } = await import(
    "./reservation-administration.service"
  );
  const { ReservationRestorationService } = await import(
    "./reservation-restoration.service"
  );
  const id = workspaceReservationIdSchema.make("reservation-pending");
  const activePaymentAttemptId = paymentAttemptIdSchema.make("payment-pending");
  const current = workspaceReservationFixture({
    id,
    activePaymentAttemptId,
    dotyposReservationId: DotyposReservationIdSchema.make("dotypos-pending"),
    fulfillmentState: "not_started",
    paymentState: "pending",
    reservationState: "held",
    updatedAt: Temporal.Now.instant(),
  });
  const details = workspaceReservationDetailsFixture({
    id,
    dotyposReservationId: DotyposReservationIdSchema.make("dotypos-pending"),
    providerStatus: "NEW",
  });
  const cancelReservation = mock(() => Effect.void);
  const completeRequestedCancellation = mock(() => Effect.void);
  const claimRequestedCancellation = mock(() =>
    Effect.succeed(claimedFrom(current))
  );

  const result = await Effect.gen(function* () {
    const service = yield* ReservationAdministrationService;
    return yield* service.cancel({
      actor: testActor,
      force: true,
      reservationId: id,
      sendCancellationEmail: false,
    });
  }).pipe(
    Effect.provide(
      ReservationAdministrationService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            await invoiceCancellationFakes(),
            Layer.mock(ReservationRestorationService, {}),
            Layer.mock(DotyposService, { cancelReservation }),
            Layer.mock(WorkspaceReservationEmailService, {}),
            Layer.mock(WorkspaceReservationRepository, {
              claimRequestedCancellation,
              findById: () => Effect.succeed(current),
              markRequestedCancellationFailed: () => Effect.void,
              completeRequestedCancellation,
            }),
            Layer.mock(WorkspaceReservationService, {
              getReservation: () => Effect.succeed(details),
            })
          )
        )
      )
    ),
    Effect.runPromise
  );

  expect(result).toEqual({
    outcome: "cancelled",
    email: "not_requested",
    invoice: null,
  });
  expect(claimRequestedCancellation).toHaveBeenCalledWith({
    cause: "operator",
    expectedDotyposReservationId: details.dotyposReservationId,
    id,
    pendingPaymentCancellation: {
      paymentAttemptId: activePaymentAttemptId,
      failureCode: "admin_forced_payment_cancellation",
    },
    staleCancellingBefore: expect.any(Temporal.Instant),
  });
  expect(cancelReservation).toHaveBeenCalledWith("dotypos-pending");
  expect(completeRequestedCancellation).toHaveBeenCalledWith({
    id,
    cancelledAt: expect.any(Temporal.Instant),
    claimedAt: current.updatedAt,
    failureCode: "admin_forced_payment_cancellation",
  });
});

test("retrying an already-cancelled reservation does not email again", async () => {
  const { WorkspaceReservationEmailService } = await import(
    "@/features/checkout/backend/fulfillment/workspace-reservation-email.service"
  );
  const { WorkspaceReservationRepository } = await import(
    "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
  );
  const { WorkspaceReservationService } = await import(
    "@/features/reservation/backend/workspace-reservation.service"
  );
  const { ReservationAdministrationService } = await import(
    "./reservation-administration.service"
  );
  const { ReservationRestorationService } = await import(
    "./reservation-restoration.service"
  );
  const id = Schema.decodeUnknownSync(workspaceReservationIdSchema)(
    "reservation-cancelled"
  );
  const sendCancellationEmail = mock(() => Effect.void);

  const result = await Effect.gen(function* () {
    const service = yield* ReservationAdministrationService;
    return yield* service.cancel({
      actor: testActor,
      reservationId: id,
      sendCancellationEmail: true,
    });
  }).pipe(
    Effect.provide(
      ReservationAdministrationService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            await invoiceCancellationFakes(),
            Layer.mock(ReservationRestorationService, {}),
            Layer.mock(DotyposService, {}),
            Layer.mock(WorkspaceReservationEmailService, {
              sendCancellationEmail,
            }),
            Layer.mock(WorkspaceReservationRepository, {
              findById: () =>
                Effect.succeed(
                  workspaceReservationFixture({
                    id,
                    reservationState: "cancelled",
                  })
                ),
            }),
            Layer.mock(WorkspaceReservationService, {
              getReservation: () => Effect.die("details must not be loaded"),
            })
          )
        )
      )
    ),
    Effect.runPromise
  );

  expect(result).toEqual({
    outcome: "already_cancelled",
    email: "not_requested",
    invoice: null,
  });
  expect(sendCancellationEmail).not.toHaveBeenCalled();
});

test("refuses cancellation while the confirmation email is still delivering", async () => {
  const { WorkspaceReservationEmailService } = await import(
    "@/features/checkout/backend/fulfillment/workspace-reservation-email.service"
  );
  const { WorkspaceReservationRepository } = await import(
    "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
  );
  const { WorkspaceReservationService } = await import(
    "@/features/reservation/backend/workspace-reservation.service"
  );
  const { ReservationAdministrationError, ReservationAdministrationService } =
    await import("./reservation-administration.service");
  const { ReservationRestorationService } = await import(
    "./reservation-restoration.service"
  );
  const id = Schema.decodeUnknownSync(workspaceReservationIdSchema)(
    "reservation-awaiting-delivery"
  );
  const cancelReservation = mock(() =>
    Effect.die("awaiting delivery must not cancel at the provider")
  );
  const claimRequestedCancellation = mock(() =>
    Effect.die("awaiting delivery must not claim cancellation")
  );

  const result = await Effect.gen(function* () {
    const service = yield* ReservationAdministrationService;
    return yield* service.cancel({
      actor: testActor,
      reservationId: id,
      sendCancellationEmail: true,
    });
  }).pipe(
    Effect.provide(
      ReservationAdministrationService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            await invoiceCancellationFakes(),
            Layer.mock(ReservationRestorationService, {}),
            Layer.mock(DotyposService, { cancelReservation }),
            Layer.mock(WorkspaceReservationEmailService, {}),
            Layer.mock(WorkspaceReservationRepository, {
              claimRequestedCancellation,
              findById: () =>
                Effect.succeed(
                  workspaceReservationFixture({
                    id,
                    dotyposReservationId: DotyposReservationIdSchema.make(
                      "dotypos-awaiting-delivery"
                    ),
                    fulfillmentState: "awaiting_delivery",
                    fulfilledAt: null,
                    paymentState: "paid",
                    reservationState: "confirmed",
                    updatedAt: Temporal.Now.instant(),
                  })
                ),
            }),
            Layer.mock(WorkspaceReservationService, {
              getReservation: () => Effect.die("details must not be loaded"),
            })
          )
        )
      )
    ),
    Effect.flip,
    Effect.runPromise
  );

  expect(result).toBeInstanceOf(ReservationAdministrationError);
  expect(result).toMatchObject({
    code: "not_cancellable",
    reason: "delivery_in_progress",
    message:
      "The confirmation email is still being delivered. Try again after delivery completes.",
  });
  expect(cancelReservation).not.toHaveBeenCalled();
  expect(claimRequestedCancellation).not.toHaveBeenCalled();
});

test("resumes a stale cancellation after an interrupted request", async () => {
  const { WorkspaceReservationEmailService } = await import(
    "@/features/checkout/backend/fulfillment/workspace-reservation-email.service"
  );
  const { WorkspaceReservationRepository } = await import(
    "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
  );
  const { WorkspaceReservationService } = await import(
    "@/features/reservation/backend/workspace-reservation.service"
  );
  const { ReservationAdministrationService } = await import(
    "./reservation-administration.service"
  );
  const { ReservationRestorationService } = await import(
    "./reservation-restoration.service"
  );
  const id = Schema.decodeUnknownSync(workspaceReservationIdSchema)(
    "reservation-interrupted"
  );
  const current = workspaceReservationFixture({
    id,
    dotyposReservationId: DotyposReservationIdSchema.make(
      "dotypos-interrupted"
    ),
    fulfillmentState: "fulfilled",
    reservationState: "cancelling",
    updatedAt: Temporal.Now.instant().subtract({ minutes: 2 }),
  });
  const details = workspaceReservationDetailsFixture({
    id,
    dotyposReservationId: DotyposReservationIdSchema.make(
      "dotypos-interrupted"
    ),
    providerStatus: "CANCELLED",
  });
  const claimRequestedCancellation = mock(() =>
    Effect.succeed(claimedFrom(current))
  );
  const completeRequestedCancellation = mock(() => Effect.void);

  const result = await Effect.gen(function* () {
    const service = yield* ReservationAdministrationService;
    return yield* service.cancel({
      actor: testActor,
      reservationId: id,
      sendCancellationEmail: false,
    });
  }).pipe(
    Effect.provide(
      ReservationAdministrationService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            await invoiceCancellationFakes(),
            Layer.mock(ReservationRestorationService, {}),
            Layer.mock(DotyposService, {
              cancelReservation: () => Effect.die("already cancelled"),
              getReservationWithoutCustomer: () =>
                Effect.succeed(
                  Schema.decodeSync(DotyposReservationSchema)({
                    id: "dotypos-interrupted",
                    _branchId: "branch",
                    _cloudId: "cloud",
                    _customerId: details.dotyposCustomerId,
                    _tableId: "table",
                    startDate: details.reservedFrom.toString(),
                    endDate: details.reservedUntil.toString(),
                    seats: "1",
                    status: "CANCELLED",
                  })
                ),
            }),
            Layer.mock(WorkspaceReservationEmailService, {}),
            Layer.mock(WorkspaceReservationRepository, {
              claimRequestedCancellation,
              findById: () => Effect.succeed(current),
              markRequestedCancellationFailed: () => Effect.void,
              completeRequestedCancellation,
              recordDotyposCancellation: () => Effect.succeed(null),
            }),
            Layer.mock(WorkspaceReservationService, {
              getReservation: () => Effect.succeed(details),
            })
          )
        )
      )
    ),
    Effect.runPromise
  );

  expect(result).toEqual({
    outcome: "cancelled",
    email: "not_requested",
    invoice: null,
  });
  expect(claimRequestedCancellation).toHaveBeenCalledWith({
    cause: "operator",
    expectedDotyposReservationId: details.dotyposReservationId,
    id,
    staleCancellingBefore: expect.any(Temporal.Instant),
  });
  expect(completeRequestedCancellation).toHaveBeenCalledWith({
    id,
    cancelledAt: expect.any(Temporal.Instant),
    claimedAt: current.updatedAt,
    failureCode: null,
  });
});

test("reconciles a duplicate provider failure after another worker cancelled", async () => {
  const { WorkspaceReservationEmailService } = await import(
    "@/features/checkout/backend/fulfillment/workspace-reservation-email.service"
  );
  const { WorkspaceReservationRepository } = await import(
    "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
  );
  const { WorkspaceReservationService } = await import(
    "@/features/reservation/backend/workspace-reservation.service"
  );
  const { ReservationAdministrationService } = await import(
    "./reservation-administration.service"
  );
  const { ReservationRestorationService } = await import(
    "./reservation-restoration.service"
  );
  const id = Schema.decodeUnknownSync(workspaceReservationIdSchema)(
    "reservation-provider-race"
  );
  const current = workspaceReservationFixture({
    id,
    dotyposReservationId: DotyposReservationIdSchema.make(
      "dotypos-provider-race"
    ),
    fulfillmentState: "fulfilled",
    paymentState: "paid",
    reservationState: "cancelling",
    updatedAt: Temporal.Now.instant().subtract({ minutes: 2 }),
  });
  const confirmed = workspaceReservationDetailsFixture({
    id,
    dotyposReservationId: DotyposReservationIdSchema.make(
      "dotypos-provider-race"
    ),
    providerStatus: "CONFIRMED",
  });
  const cancelled = workspaceReservationDetailsFixture({
    ...confirmed,
    providerStatus: "CANCELLED",
  });
  const getReservation = mock(() =>
    Effect.succeed(
      getReservation.mock.calls.length === 1 ? confirmed : cancelled
    )
  );
  const markRequestedCancellationFailed = mock(() => Effect.void);
  const completeRequestedCancellation = mock(() => Effect.void);

  const result = await Effect.gen(function* () {
    const service = yield* ReservationAdministrationService;
    return yield* service.cancel({
      actor: testActor,
      reservationId: id,
      sendCancellationEmail: false,
    });
  }).pipe(
    Effect.provide(
      ReservationAdministrationService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            await invoiceCancellationFakes(),
            Layer.mock(ReservationRestorationService, {}),
            Layer.mock(DotyposService, {
              cancelReservation: () => Effect.fail(dotyposError()),
            }),
            Layer.mock(WorkspaceReservationEmailService, {}),
            Layer.mock(WorkspaceReservationRepository, {
              claimRequestedCancellation: () =>
                Effect.succeed(claimedFrom(current)),
              findById: () => Effect.succeed(current),
              markRequestedCancellationFailed,
              completeRequestedCancellation,
            }),
            Layer.mock(WorkspaceReservationService, { getReservation })
          )
        )
      )
    ),
    Effect.runPromise
  );

  expect(result).toEqual({
    outcome: "cancelled",
    email: "not_requested",
    invoice: null,
  });
  expect(getReservation).toHaveBeenCalledTimes(2);
  expect(markRequestedCancellationFailed).not.toHaveBeenCalled();
  expect(completeRequestedCancellation).toHaveBeenCalledTimes(1);
});

const cancelWith = async ({
  current,
  details = { providerStatus: "CONFIRMED" },
  findById = () => Effect.succeed(current),
  getReservation = () =>
    Effect.succeed(
      workspaceReservationDetailsFixture({
        id: workspaceReservationIdSchema.make("reservation-refusal"),
        dotyposReservationId:
          DotyposReservationIdSchema.make("dotypos-refusal"),
        ...details,
      })
    ),
  claimRequestedCancellation = () => Effect.succeed(claimedFrom(current)),
  cancelReservation = () => Effect.void,
  completeRequestedCancellation = () => Effect.void,
  markRequestedCancellationFailed = () => Effect.void,
  force,
}: {
  readonly current: WorkspaceReservation | null;
  readonly details?: Partial<WorkspaceReservationDetails>;
  readonly findById?: () => Effect.Effect<
    WorkspaceReservation | null,
    EffectDrizzleQueryError
  >;
  readonly getReservation?: () => Effect.Effect<
    WorkspaceReservationDetails,
    WorkspaceReservationDetailsError
  >;
  readonly claimRequestedCancellation?: () => Effect.Effect<
    ClaimedReservation | null,
    EffectDrizzleQueryError
  >;
  readonly cancelReservation?: () => Effect.Effect<void, DotyposUnavailable>;
  readonly completeRequestedCancellation?: () => Effect.Effect<
    void,
    EffectDrizzleQueryError
  >;
  readonly markRequestedCancellationFailed?: () => Effect.Effect<
    void,
    EffectDrizzleQueryError
  >;
  readonly force?: boolean;
}) => {
  const { WorkspaceReservationEmailService } = await import(
    "@/features/checkout/backend/fulfillment/workspace-reservation-email.service"
  );
  const { WorkspaceReservationRepository } = await import(
    "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository"
  );
  const { WorkspaceReservationService } = await import(
    "@/features/reservation/backend/workspace-reservation.service"
  );
  const { ReservationAdministrationService } = await import(
    "./reservation-administration.service"
  );
  const { ReservationRestorationService } = await import(
    "./reservation-restoration.service"
  );
  return Effect.gen(function* () {
    const service = yield* ReservationAdministrationService;
    return yield* service.cancel({
      actor: testActor,
      ...(force !== undefined && { force }),
      reservationId: workspaceReservationIdSchema.make("reservation-refusal"),
      sendCancellationEmail: false,
    });
  }).pipe(
    Effect.provide(
      ReservationAdministrationService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            await invoiceCancellationFakes(),
            Layer.mock(ReservationRestorationService, {}),
            Layer.mock(DotyposService, { cancelReservation }),
            Layer.mock(WorkspaceReservationEmailService, {}),
            Layer.mock(WorkspaceReservationRepository, {
              claimRequestedCancellation,
              findById,
              markRequestedCancellationFailed,
              completeRequestedCancellation,
            }),
            Layer.mock(WorkspaceReservationService, {
              getReservation,
            })
          )
        )
      )
    ),
    Effect.flip,
    Effect.runPromise
  );
};

const cancellableReservation: WorkspaceReservation =
  workspaceReservationFixture({
    id: workspaceReservationIdSchema.make("reservation-refusal"),
    dotyposReservationId: DotyposReservationIdSchema.make("dotypos-refusal"),
    fulfillmentState: "fulfilled",
    paymentState: "paid",
    reservationState: "confirmed",
    failureCode: null,
    activePaymentAttemptId: null,
    updatedAt: Temporal.Instant.from("2026-08-10T10:00:00Z"),
  });

test("explains each refusal before claiming the reservation", async () => {
  const claimRequestedCancellation = mock(() => Effect.die("no claim"));
  const refusal = async (
    input: Omit<Parameters<typeof cancelWith>[0], "claimRequestedCancellation">
  ) => {
    const error = await cancelWith({
      ...input,
      claimRequestedCancellation,
    });
    return { code: error.code, reason: error.reason };
  };

  expect(
    await Promise.all([
      refusal({ current: null }),
      refusal({
        current: null,
        findById: () => Effect.fail(queryError("database down")),
      }),
      refusal({
        current: {
          ...cancellableReservation,
          fulfillmentState: "processing",
          fulfilledAt: null,
        },
      }),
      refusal({
        current: { ...cancellableReservation, reservationState: "draft" },
      }),
      refusal({
        current: cancellableReservation,
        getReservation: () => Effect.fail(detailsError("Dotypos down")),
      }),
      refusal({
        current: { ...cancellableReservation, paymentState: "pending" },
        force: true,
      }),
    ])
  ).toEqual([
    { code: "not_found", reason: "not_found" },
    { code: "cancellation_failed", reason: "reservation_unavailable" },
    { code: "not_cancellable", reason: "confirmation_in_progress" },
    { code: "not_cancellable", reason: "invalid_state" },
    { code: "cancellation_failed", reason: "details_unavailable" },
    { code: "not_cancellable", reason: "pending_payment" },
  ]);
  expect(claimRequestedCancellation).not.toHaveBeenCalled();
});

test("stops without cancelling in Dotypos when the claim fails or loses a race", async () => {
  const cancelReservation = mock(() => Effect.void);
  const lockTimeout = queryError("lock timeout");

  const failed = await cancelWith({
    current: cancellableReservation,
    claimRequestedCancellation: () => Effect.fail(lockTimeout),
    cancelReservation,
  });
  const changed = await cancelWith({
    current: cancellableReservation,
    claimRequestedCancellation: () => Effect.succeed(null),
    cancelReservation,
  });

  expect(failed).toMatchObject({
    code: "cancellation_failed",
    reason: "claim_failed",
    cause: lockTimeout,
  });
  expect(changed).toMatchObject({ code: "not_cancellable", reason: "changed" });
  expect(cancelReservation).not.toHaveBeenCalled();
});

test("marks the claim failed when Dotypos or the local record fails", async () => {
  const completeRequestedCancellation = mock(() => Effect.void);
  const markRequestedCancellationFailed = mock(() => Effect.void);
  const dotyposRefused = dotyposError();
  const writeConflict = queryError("write conflict");

  const dotyposFailed = await cancelWith({
    current: cancellableReservation,
    cancelReservation: () => Effect.fail(dotyposRefused),
    getReservation: mock()
      .mockReturnValueOnce(
        Effect.succeed(
          workspaceReservationDetailsFixture({
            id: workspaceReservationIdSchema.make("reservation-refusal"),
            dotyposReservationId:
              DotyposReservationIdSchema.make("dotypos-refusal"),
            providerStatus: "CONFIRMED",
          })
        )
      )
      .mockReturnValueOnce(Effect.fail(detailsError("Dotypos down"))),
    completeRequestedCancellation,
    markRequestedCancellationFailed,
  });
  expect(dotyposFailed).toMatchObject({
    code: "cancellation_failed",
    reason: "dotypos_failed",
    cause: dotyposRefused,
  });
  expect(completeRequestedCancellation).not.toHaveBeenCalled();
  expect(markRequestedCancellationFailed).toHaveBeenLastCalledWith({
    id: cancellableReservation.id,
    claimedAt: cancellableReservation.updatedAt,
    failureCode: "admin_dotypos_cancel_failed",
  });

  const recordFailed = await cancelWith({
    current: {
      ...cancellableReservation,
      reservationState: "cancellation_failed",
      cancellationCause: "operator",
      paymentState: "cancelled",
      failureCode: "renamed_code",
    },
    completeRequestedCancellation: () => Effect.fail(writeConflict),
    markRequestedCancellationFailed,
  });
  expect(recordFailed).toMatchObject({
    code: "cancellation_failed",
    reason: "record_failed",
    cause: writeConflict,
  });
  expect(markRequestedCancellationFailed).toHaveBeenLastCalledWith({
    id: cancellableReservation.id,
    claimedAt: cancellableReservation.updatedAt,
    failureCode: "admin_forced_payment_cancellation",
  });

  await cancelWith({
    current: {
      ...cancellableReservation,
      failureCode: "admin_forced_payment_cancellation",
    },
    completeRequestedCancellation: () => Effect.fail(writeConflict),
    markRequestedCancellationFailed,
  });
  expect(markRequestedCancellationFailed).toHaveBeenLastCalledWith({
    id: cancellableReservation.id,
    claimedAt: cancellableReservation.updatedAt,
    failureCode: "admin_local_cancel_failed",
  });
});
