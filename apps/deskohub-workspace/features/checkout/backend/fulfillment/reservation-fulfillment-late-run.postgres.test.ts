import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, mock, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposReservationCancelledError,
  DotyposReservationIdSchema,
  DotyposService,
} from "@deskohub/dotypos";
import { type EmailDeliveryId, EmailDeliveryIdSchema } from "@deskohub/email";
import {
  AlgoPinSchema,
  IgloohomePinIdSchema,
  IgloohomeService,
} from "@deskohub/igloohome";
import { PAID_FULFILLMENT_PROCESSING_RETRY_AFTER_MS } from "@deskohub/workspace-backend/features/reservation/fulfillment-run-staleness";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { NodeCrypto } from "@effect/platform-node";
import { eq } from "drizzle-orm";
import { Deferred, Effect, Fiber, Layer } from "effect";
import { reservationAccessGrants, workspaceReservations } from "@/db/schema";
import { backendEnv, env, getAccountingDocumentSnapshotSecret } from "@/env";
import { workspaceReservationDetailsFixture } from "@/features/reservation/backend/workspace-reservation.test-utils";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { insertContractWithdrawal } from "@/shared/testing/contract-withdrawal-row.test-utils";
import {
  fixtureReservationAuthorId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";

mock.module("server-only", () => ({}));
mock.module("@/env", () => ({
  backendEnv,
  env,
  getAccountingDocumentSnapshotSecret,
}));

// Services load after the module mocks.
const { CustomerEmailLocaleService, ReservationAuthorDirectory } = await import(
  "@/features/account"
);
const { ReservationInvoiceService } = await import(
  "@/features/accounting/backend/reservation-invoice.service"
);
const { recordCheckoutAnalytics } = await import(
  "@/features/checkout/backend/analytics/checkout-analytics.service.mock"
);
const { WorkspaceCheckoutAccessCodeService } = await import(
  "@/features/checkout/backend/reservation/access-code.service"
);
const { ReservationCancellation } = await import(
  "@/features/reservation/backend/reservation-cancellation.service"
);
const { WorkspaceReservationRepository } = await import(
  "@/features/reservation/backend/workspace-reservation.repository"
);
const { WorkspaceReservationService } = await import(
  "@/features/reservation/backend/workspace-reservation.service"
);
const { ReservationAccessRepository } = await import(
  "@/features/reservation-access/backend/reservation-access.repository"
);
const { ReservationAccessService } = await import(
  "@/features/reservation-access/backend/reservation-access.service"
);
const { FulfillmentLedger } = await import("./fulfillment-ledger.repository");
const { ReservationFulfillment } = await import(
  "./reservation-fulfillment.service"
);
const { WorkspaceReservationEmailService } = await import(
  "./workspace-reservation-email.service"
);

const database = await createWorkspacePostgresSuiteDatabase("late_run");
afterAll(() => database?.close());

/** The provider call or read the run is stuck in while the customer withdraws. */
type StuckIn =
  | "reservation-read"
  | "door-code"
  | "before-dotypos-confirms"
  | "after-dotypos-confirms"
  | "email-language"
  | "email";

describe.skipIf(!database)(
  "a slow confirmation run that resumes after the withdrawal finished",
  () => {
    if (!database) return;
    const { db, pool } = database;

    const book = async (reservation: "confirmed" | "held") => {
      const { id, dotyposReservationId } = await Effect.runPromise(
        workspaceFixtures(db).reservation({
          stage: { reservation, payment: "paid", fulfillment: "not_started" },
        })
      );
      if (!dotyposReservationId) throw new Error("The booking has no hold.");
      return { id, dotyposReservationId };
    };

    /** Runs fulfillment until it is stuck, and hands over the ways to go on. */
    const startRun = async (
      { id, dotyposReservationId }: Awaited<ReturnType<typeof book>>,
      stuckIn: StuckIn
    ) => {
      const reached = Deferred.makeUnsafe<void>();
      const resume = Deferred.makeUnsafe<void>();
      const at = (point: StuckIn) =>
        point === stuckIn
          ? Deferred.succeed(reached, undefined).pipe(
              Effect.andThen(Deferred.await(resume))
            )
          : Effect.void;
      const reservedFrom = Temporal.Now.instant()
        .add({ hours: 48 })
        .round("hour");
      let providerStatus: "CONFIRMED" | "CANCELLED" | "NEW" =
        stuckIn === "before-dotypos-confirms" ||
        stuckIn === "after-dotypos-confirms"
          ? "NEW"
          : "CONFIRMED";
      const details = Effect.sync(() => ({
        ...workspaceReservationDetailsFixture({
          id,
          dotyposReservationId:
            DotyposReservationIdSchema.make(dotyposReservationId),
          dotyposCustomerId: DotyposCustomerIdSchema.make("dotypos-customer"),
          reservationDetails: {
            kind: "cowork",
            entryTier: "basic",
            coffee: false,
          },
          reservedFrom,
          reservedUntil: reservedFrom.add({ hours: 8 }),
          locale: "cs-CZ",
        }),
        providerStatus,
      }));
      const dotypos = Layer.mock(DotyposService, {
        // Refuses a cancelled booking, as the conditional provider write does.
        confirmReservation: (reservationId) =>
          Effect.gen(function* () {
            yield* at("before-dotypos-confirms");
            if (providerStatus === "CANCELLED") {
              return yield* new DotyposReservationCancelledError({
                reservationId,
                message: "Synthetic cancelled booking",
              });
            }
            providerStatus = "CONFIRMED";
            yield* at("after-dotypos-confirms");
          }),
        cancelReservation: () =>
          Effect.sync(() => {
            providerStatus = "CANCELLED";
          }),
      });
      const issueDoorCode = mock(() =>
        at("door-code").pipe(
          Effect.as({
            pin: AlgoPinSchema.make("1234567"),
            pinId: IgloohomePinIdSchema.make(crypto.randomUUID()),
          })
        )
      );
      const send = mock(() =>
        at("email").pipe(
          Effect.as<EmailDeliveryId>(
            EmailDeliveryIdSchema.make(`resend-${crypto.randomUUID()}`)
          )
        )
      );
      const accessCodes = WorkspaceCheckoutAccessCodeService.Default.pipe(
        Layer.provide(ReservationAccessService.Default),
        Layer.provide(
          Layer.merge(
            ReservationAccessRepository.Default,
            Layer.mock(IgloohomeService, { issueHourlyAlgoPin: issueDoorCode })
          )
        ),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(database.layer)
      );
      const fulfillment = ReservationFulfillment.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            FulfillmentLedger.Default,
            WorkspaceReservationRepository.Default,
            recordCheckoutAnalytics().layer,
            accessCodes,
            dotypos,
            Layer.mock(ReservationInvoiceService, {
              issueAfterFulfillment: () => Effect.void,
            }),
            Layer.mock(WorkspaceReservationService, {
              getReservation: () =>
                at("reservation-read").pipe(Effect.andThen(details)),
            }),
            Layer.mock(CustomerEmailLocaleService, {
              byDotyposCustomer: () =>
                at("email-language").pipe(
                  Effect.as({ kind: "guest" as const })
                ),
            }),
            Layer.mock(ReservationAuthorDirectory, {
              describe: () => Effect.succeed(new Map()),
            }),
            Layer.mock(WorkspaceReservationEmailService, {
              sendPaidReservationEmails: send,
            })
          ).pipe(Layer.provideMerge(database.layer))
        )
      );
      const cancellation = ReservationCancellation.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            dotypos,
            WorkspaceReservationRepository.Default,
            Layer.mock(WorkspaceReservationService, {
              getReservation: () => details,
            })
          )
        ),
        Layer.provide(database.layer)
      );

      const running = Effect.runFork(
        Effect.flatMap(ReservationFulfillment, (service) =>
          service.run(id)
        ).pipe(Effect.provide(fulfillment))
      );
      await Effect.runPromise(
        Deferred.await(reached).pipe(Effect.timeout("10 seconds"))
      );
      // The run makes no progress for longer than its claim lasts.
      await Effect.runPromise(
        db
          .update(workspaceReservations)
          .set({
            updatedAt: Temporal.Now.instant().subtract({
              milliseconds: PAID_FULFILLMENT_PROCESSING_RETRY_AFTER_MS + 1000,
            }),
          })
          .where(eq(workspaceReservations.id, id))
      );

      return {
        send,
        issueDoorCode,
        cancel: (
          entryPackWithdrawal?: Parameters<
            typeof ReservationCancellation.Service.cancel
          >[0]["entryPackWithdrawal"]
        ) =>
          Effect.runPromise(
            Effect.flatMap(ReservationCancellation, (service) =>
              service.cancel({
                reservationId: id,
                cause: "customer_withdrawal",
                ...(entryPackWithdrawal && { entryPackWithdrawal }),
              })
            ).pipe(Effect.provide(cancellation))
          ),
        finish: async () => {
          await Effect.runPromise(Deferred.succeed(resume, undefined));
          await Effect.runPromise(Fiber.await(running));
          const [stored] = await Effect.runPromise(
            db
              .select({
                reservation: workspaceReservations.reservationState,
                cause: workspaceReservations.cancellationCause,
                grant: reservationAccessGrants.state,
                code: reservationAccessGrants.accessCode,
              })
              .from(workspaceReservations)
              .leftJoin(
                reservationAccessGrants,
                eq(
                  reservationAccessGrants.workspaceReservationId,
                  workspaceReservations.id
                )
              )
              .where(eq(workspaceReservations.id, id))
          );
          return { ...stored, provider: providerStatus };
        },
      };
    };

    const ended = {
      reservation: "cancelled",
      cause: "customer_withdrawal",
      provider: "CANCELLED",
      code: null,
    };

    /** Pays for the booking with an entry of a pack its customer withdraws from. */
    const withdrawEntryPack = async (reservationId: WorkspaceReservationId) => {
      const passId = orderIdSchema.make(crypto.randomUUID());
      const today = Temporal.Now.plainDateISO("Europe/Prague");
      await pool.query(
        `insert into orders (id, kind, dotypos_customer_id, payment_state, fulfillment_state, paid_at)
         values ($1, 'pass-purchase', 'dotypos-customer', 'paid', 'not_started', now())`,
        [passId]
      );
      await pool.query(
        `insert into pass_purchases (id, buyer_account_id, holder_account_id, product, tier,
           entry_count, status, valid_from, valid_until, quote, locale, created_at)
         values ($1, $2, $2, 'entry-pack', 'open-space', 5, 'active', $3, $4, '{}', 'en-US', now())`,
        [
          passId,
          fixtureReservationAuthorId,
          today.toString(),
          today.add({ days: 60 }).toString(),
        ]
      );
      await pool.query(
        "insert into pass_entry_claims (reservation_id, pass_id, date, status) values ($1, $2, $3, 'consumed')",
        [reservationId, passId, today.add({ days: 2 }).toString()]
      );
      await Effect.runPromise(
        insertContractWithdrawal(db, { kind: "entry-pack", contractId: passId })
      );
      return {
        passId,
        submittedOn: plainDateStringSchema.make(today.toString()),
      };
    };

    // Only the last check before the send stops a run stuck in "email-language".
    test.each(["reservation-read", "door-code", "email-language"] as const)(
      "stuck in %s, it sends nothing and keeps no code",
      async (stuckIn) => {
        const booking = await book("confirmed");
        const run = await startRun(booking, stuckIn);
        await Effect.runPromise(
          insertContractWithdrawal(db, { contractId: booking.id })
        );
        expect(await run.cancel()).toMatchObject({ outcome: "cancelled" });

        const after = await run.finish();
        expect(after).toMatchObject(ended);
        expect(after.grant).not.toBe("issued");
        expect(run.send).not.toHaveBeenCalled();
      }
    );

    test.each(["before-dotypos-confirms", "after-dotypos-confirms"] as const)(
      "stuck %s, it leaves a withdrawn Entry pack's booking cancelled",
      async (stuckIn) => {
        const booking = await book("held");
        const run = await startRun(booking, stuckIn);
        const withdrawal = await withdrawEntryPack(booking.id);
        expect(await run.cancel(withdrawal)).toMatchObject({
          outcome: "cancelled",
        });

        expect(await run.finish()).toMatchObject(ended);
        expect(run.issueDoorCode).not.toHaveBeenCalled();
        expect(run.send).not.toHaveBeenCalled();
      }
    );

    // No check before the send can stop an email already being sent.
    test("stuck in the email itself, it leaves the booking cancelled without a code", async () => {
      const booking = await book("confirmed");
      const run = await startRun(booking, "email");
      await Effect.runPromise(
        insertContractWithdrawal(db, { contractId: booking.id })
      );
      expect(await run.cancel()).toMatchObject({ outcome: "cancelled" });

      expect(await run.finish()).toMatchObject(ended);
      expect(run.send).toHaveBeenCalledTimes(1);
    });
  }
);
