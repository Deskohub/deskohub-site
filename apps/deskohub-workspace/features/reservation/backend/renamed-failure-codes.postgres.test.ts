import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  type DotyposReservationId,
  DotyposReservationIdSchema,
  DotyposService,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { NexiOrderIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import {
  paymentAttemptUnpaidOutcomes,
  reservationHoldOutcomes,
} from "@deskohub/workspace-backend/db/schema";
import {
  getReservationOperatorNotice,
  getReservationStatusNote,
} from "@deskohub/workspace-backend/features/administration/reservation-notices";
import {
  getAdministrationReservationLifecycle,
  getAdministrationReservationStatus,
} from "@deskohub/workspace-backend/features/administration/reservation-status";
import {
  heldPaymentNeedsReview,
  paymentAbandoned,
} from "@deskohub/workspace-backend/features/administration/reservation-status-facts";
import { toCheckoutStatusKind } from "@deskohub/workspace-backend/features/checkout/backend/checkout/checkout-reservation-status-kind";
import { isUnconfirmedHoldCreation } from "@deskohub/workspace-backend/features/checkout/backend/holds/unconfirmed-hold-creation";
import { selectCheckoutPaymentProvider } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-provider-selection";
import {
  explainedEndingColumns,
  unpaidOutcomeColumns,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/unpaid-outcome";
import { isCancelledOnRequest } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-lifecycle.repository";
import { listHeldPassWithdrawals } from "@deskohub/workspace-backend/features/passes/admin/pass-withdrawals";
import { listUnreleasedPasses } from "@deskohub/workspace-backend/features/passes/admin/unreleased-passes";
import { AvailabilityClaims } from "@deskohub/workspace-backend/features/reservation/backend/availability-claims";
import {
  explainedFailureColumns,
  holdOutcomeColumns,
} from "@deskohub/workspace-backend/features/reservation/backend/hold-outcome";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { asc, eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  paymentAttempts,
  paymentStates,
  reservationStates,
  workspaceReservations,
} from "@/db/schema";
import { recordCheckoutAnalytics } from "@/features/checkout/backend/analytics/checkout-analytics.service.mock";
import { FulfillmentLedger } from "@/features/checkout/backend/fulfillment/fulfillment-ledger.repository";
import { holdReleaseDotypos } from "@/features/checkout/backend/holds/hold-release-dotypos.test-utils";
import { ReservationHoldCleanupService } from "@/features/checkout/backend/holds/reservation-hold-cleanup.service";
import { UnpaidHoldRelease } from "@/features/checkout/backend/holds/unpaid-hold-release.service";
import { ProviderPaymentFinalizationService } from "@/features/checkout/backend/payment/provider-payment-finalization.service";
import { PaymentLifecycleRepository } from "@/features/checkout/backend/repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "@/features/checkout/backend/repositories/qr-payment.repository";
import { paymentAttemptIdSchema } from "@/features/checkout/checkout-identifiers";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import {
  fixtureReservationAuthorId,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { plainDateStringSchema } from "@/shared/utils/temporal";
import { WorkspaceReservationRepository } from "./workspace-reservation.repository";

const stored = await createWorkspacePostgresSuiteDatabase("stored_codes");
const renamed = await createWorkspacePostgresSuiteDatabase("renamed_codes");
afterAll(() => Promise.all([stored?.close(), renamed?.close()]));

/**
 * Renames every failure code as it is written, whoever writes it. Triggers
 * fire in name order, so this one runs after the ones that derive outcomes.
 */
const renameEveryCode = `
  create function rename_code(code text) returns text language sql as
    $$ select case when code like 'renamed-%' then code
         else 'renamed-' || md5(code) end $$;
  create function rename_reservation_codes() returns trigger language plpgsql as $$
  begin
    new.failure_code := rename_code(new.failure_code);
    new.fulfillment_failure_code := rename_code(new.fulfillment_failure_code);
    return new;
  end $$;
  create function rename_attempt_code() returns trigger language plpgsql as $$
  begin
    new.failure_code := rename_code(new.failure_code);
    return new;
  end $$;
  create trigger zz_rename_codes before insert or update on workspace_reservations
    for each row execute function rename_reservation_codes();
  create trigger zz_rename_codes before insert or update on payment_attempts
    for each row execute function rename_attempt_code();
`;

const now = Temporal.Instant.from("2027-04-10T10:00:00Z");
const holdExpiresAt = now.subtract({ hours: 1 });

type Database = WorkspacePostgresSuiteDatabase;

/** Every way a hold ended, and a failure no decision depends on. */
const holdEndings = [
  ...reservationHoldOutcomes.map((outcome) => ({
    name: `${outcome}`,
    columns: holdOutcomeColumns(outcome),
  })),
  {
    name: "explained",
    columns: explainedFailureColumns("payment_unfinished_at_bank_step"),
  },
  { name: "none", columns: explainedFailureColumns(null) },
];

/** What staff, the customer and the sweeps see of one booking per state. */
const readBookings = async ({ db, layer }: Database) => {
  const names = new Map<WorkspaceReservationId, string>();
  for (const { name, columns } of holdEndings) {
    const bookings = reservationStates.flatMap((reservation) =>
      paymentStates.map((payment) => ({ reservation, payment }))
    );
    const rows = await Effect.runPromise(
      workspaceFixtures(db).reservations(
        bookings.map((stage) => ({
          stage,
          at: now,
          overrides: {
            ...columns,
            reservationHoldExpiresAt: holdExpiresAt,
            createdAt: now,
            updatedAt: now,
          },
        }))
      )
    );
    for (const row of rows)
      names.set(
        row.id,
        `${name} / ${row.reservationState} / ${row.paymentState}`
      );
  }
  return Effect.runPromise(
    Effect.gen(function* () {
      const reservations = yield* WorkspaceReservationRepository;
      const inSql = Effect.fnUntraced(function* (
        fact: typeof paymentAbandoned
      ) {
        const rows = yield* db
          .select({ id: workspaceReservations.id })
          .from(workspaceReservations)
          .where(fact.condition(now));
        return new Set<string>(rows.map(({ id }) => id));
      });
      const abandoned = yield* inSql(paymentAbandoned);
      const underReview = yield* inSql(heldPaymentNeedsReview);
      const page = { now, limit: 10_000 };
      const expired = new Set<string>(
        (yield* reservations.selectExpiredHolds(page)).map(({ id }) => id)
      );
      return yield* Effect.forEach(
        names,
        Effect.fnUntraced(function* ([id, name]) {
          const row = yield* reservations.findById(id);
          if (!row) throw new Error("Missing booking");
          return {
            name,
            status: getAdministrationReservationStatus(row),
            lifecycle: getAdministrationReservationLifecycle(row),
            notice: getReservationOperatorNotice(row, {
              nexiRecoveryState: undefined,
            }),
            note: getReservationStatusNote(row, {
              booking: null,
              refunded: false,
            }),
            customerStatus: toCheckoutStatusKind(row, now),
            abandoned: abandoned.has(id),
            underReview: underReview.has(id),
            awaitsCleanup: expired.has(id),
            unconfirmed: isUnconfirmedHoldCreation(row, now),
          };
        })
      );
    }).pipe(
      Effect.provide(
        WorkspaceReservationRepository.Default.pipe(Layer.provide(layer))
      )
    )
  );
};

/** Whether the cleanup releases, keeps or hands over each unpaid hold. */
const cleanUpHolds = async ({ databasePool, db, layer }: Database) => {
  const cancelled: DotyposReservationId[] = [];
  const reservations = WorkspaceReservationRepository.Default.pipe(
    Layer.provide(layer)
  );
  const cleanup = ReservationHoldCleanupService.Default.pipe(
    Layer.provide(UnpaidHoldRelease.Default),
    Layer.provide(
      Layer.mergeAll(
        layer,
        reservations,
        recordCheckoutAnalytics().layer,
        WorkspaceDatabaseAdvisoryLock.makeLayer(databasePool),
        QrPaymentRepository.Default.pipe(Layer.provide(layer)),
        Layer.mock(PaymentLifecycleRepository, {}),
        Layer.mock(ProviderPaymentFinalizationService, {}),
        Layer.mock(
          DotyposService,
          holdReleaseDotypos({
            getReservationStatus: () => Effect.succeed("NEW" as const),
            cancelReservation: (id) =>
              Effect.sync(() => {
                cancelled.push(id);
              }),
          })
        )
      )
    )
  );
  const outcomes = [];
  for (const { name, columns } of holdEndings) {
    for (const reservation of ["held", "cancellation_failed"] as const) {
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const hold = yield* workspaceFixtures(db).reservation({
            stage: { reservation },
            overrides: { ...columns, reservationHoldExpiresAt: holdExpiresAt },
          });
          const service = yield* ReservationHoldCleanupService;
          const result = yield* service.cancelOrderHold({
            orderId: hold.id,
            holdExpiresAt,
            checkedAt: now,
          });
          const [row] = yield* db
            .select()
            .from(workspaceReservations)
            .where(eq(workspaceReservations.id, hold.id));
          return {
            result,
            state: row?.reservationState,
            cancelled: cancelled.some((id) => id === hold.dotyposReservationId),
          };
        }).pipe(Effect.provide(cleanup))
      );
      outcomes.push({ name, reservation, outcome });
    }
  }
  return outcomes;
};

/** Which failed confirmations a later delivery report settles. */
const reportDeliveries = ({ db, layer }: Database) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const ledger = yield* FulfillmentLedger;
      return yield* Effect.forEach(
        [true, false],
        Effect.fnUntraced(function* (emailFailed) {
          const { id } = yield* workspaceFixtures(db).reservation({
            stage: {
              reservation: "confirmed",
              payment: "paid",
              fulfillment: "awaiting_delivery",
            },
            at: now,
          });
          const [row] = yield* db
            .update(workspaceReservations)
            .set({
              fulfillmentState: "failed",
              fulfillmentFailedAt: now,
              fulfillmentEmailFailed: emailFailed,
              fulfillmentFailureCode: emailFailed
                ? "fulfillment_email_failed"
                : "fulfillment_access_failed",
            })
            .where(eq(workspaceReservations.id, id))
            .returning();
          const customerEmailDeliveryId = row?.activeCustomerEmailDeliveryId;
          if (!customerEmailDeliveryId) throw new Error("Missing delivery");
          const bounced = yield* ledger.markCustomerEmailDeliveryFailed({
            customerEmailDeliveryId,
            failedAt: now.add({ minutes: 1 }),
          });
          const delivered = yield* ledger.markCustomerEmailDeliveryFulfilled({
            customerEmailDeliveryId,
            fulfilledAt: now.add({ minutes: 2 }),
          });
          return {
            emailFailed,
            bounced: bounced?.fulfillmentState ?? null,
            delivered: delivered?.fulfillmentState ?? null,
          };
        })
      );
    }).pipe(
      Effect.provide(FulfillmentLedger.Default.pipe(Layer.provide(layer)))
    )
  );

/** Which provider a retry uses, and whether a late payment may book again. */
const readPayments = ({ db }: Database) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const providers = [];
      const recoverable = [];
      const endings = [
        ...paymentAttemptUnpaidOutcomes.map(
          (outcome) => [outcome, unpaidOutcomeColumns(outcome)] as const
        ),
        ["explained", explainedEndingColumns("nexi_payment_declined")] as const,
      ];
      for (const [name, columns] of endings) {
        const { id } = yield* workspaceFixtures(db).reservation({
          stage: { reservation: "held", payment: "failed" },
        });
        const [attempt] = yield* db
          .insert(paymentAttempts)
          .values({
            ...columns,
            id: paymentAttemptIdSchema.make(`attempt-${id}`),
            orderId: standaloneReservationOrderId(id),
            workspaceReservationId: id,
            provider: "nexi",
            providerOrderId: NexiOrderIdSchema.make(`order-${id}`),
            state: "failed",
            amountValue: 29_000,
            amountExponent: 2,
            currency: "CZK",
          })
          .returning();
        providers.push({
          name,
          provider: selectCheckoutPaymentProvider(
            "fallback",
            {
              name: "Synthetic customer",
              email: testEmailAddress("delivered+renamed-codes"),
            },
            attempt
          ),
        });
      }
      for (const cancellationCause of [
        "operator",
        "customer_withdrawal",
        "hold_expired",
        "payment_retry",
      ] as const) {
        const row = yield* workspaceFixtures(db).reservation({
          stage: { reservation: "cancelled", payment: "expired" },
          overrides: {
            cancellationCause,
            failureCode: "admin_forced_payment_cancellation",
          },
        });
        recoverable.push({
          cancellationCause,
          final: isCancelledOnRequest(row),
        });
      }
      return { providers, recoverable };
    })
  );

const passId = orderIdSchema.make("0198c1a2-61c4-7e64-83f3-b3b69dc0dac5");
const withdrawnPassId = orderIdSchema.make(
  "0198c1a2-61c4-7e64-83f3-b3b69dc0dac6"
);

/** What the pass pages and the table availability say of each pass day. */
const readPassDays = async ({ db, layer, pool }: Database) => {
  for (const [id, status] of [
    [passId, "void"],
    [withdrawnPassId, "withdrawn"],
  ] as const) {
    await pool.query(
      `insert into orders (id, kind, dotypos_customer_id, payment_state, fulfillment_state)
       values ($1, 'pass-purchase', '1', 'not_started', 'not_started')`,
      [id]
    );
    await pool.query(
      `insert into pass_purchases
         (id, buyer_account_id, holder_account_id, product, tier, status,
          valid_from, valid_until, access_ends_on, quote, locale, created_at)
       values ($1, $2, $2, 'unlimited', 'reserved-desk', $3,
         '2027-04-01', '2027-04-30', '2027-04-01', '{}', 'en-US', now())`,
      [id, fixtureReservationAuthorId, status]
    );
    const days = holdEndings.flatMap(({ columns }) =>
      (["creating_hold", "cancelled"] as const).map((reservation) => ({
        columns,
        reservation,
      }))
    );
    for (const [index, { columns, reservation }] of days.entries()) {
      await Effect.runPromise(
        workspaceFixtures(db).reservation({
          stage: { reservation },
          customer: DotyposCustomerIdSchema.make("pass-holder"),
          overrides: {
            ...columns,
            passId: id,
            serviceDate: plainDateStringSchema.make(
              `2027-04-${String(index + 1).padStart(2, "0")}`
            ),
            passDayTableId: DotyposTableIdSchema.make(String(index)),
            passDayHoldRequestedAt: now,
            ...(reservation === "cancelled" && {
              dotyposReservationId: DotyposReservationIdSchema.make(
                `booking-${status}-${index}`
              ),
            }),
          },
        })
      );
    }
  }
  await pool.query(
    `insert into contract_withdrawals
       (contract_kind, contract_id, customer_account_id, locale, contract_label,
        submitted_at, period_ends_at, paid_amount_value, refund_amount_value,
        amount_exponent, currency)
     values ('unlimited-pass', $1, $2, 'en-US', 'Synthetic pass',
       now() - interval '50 hours', now(), 0, 0, 2, 'CZK')`,
    [withdrawnPassId, fixtureReservationAuthorId]
  );
  const services = Layer.mergeAll(
    layer,
    AvailabilityClaims.Default.pipe(Layer.provide(layer)),
    DotyposServiceMock(makeInMemoryDotypos({}).service)
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const claims = yield* AvailabilityClaims;
      const capacity = yield* claims.selectPendingPassDayCapacity({
        first: Temporal.PlainDate.from("2027-04-01"),
        last: Temporal.PlainDate.from("2027-04-30"),
      });
      const { passes, total } = yield* listUnreleasedPasses();
      const withdrawals = yield* listHeldPassWithdrawals();
      const states = yield* db
        .select({
          date: workspaceReservations.serviceDate,
          outcome: workspaceReservations.holdOutcome,
          state: workspaceReservations.reservationState,
        })
        .from(workspaceReservations)
        .where(eq(workspaceReservations.passId, passId))
        .orderBy(asc(workspaceReservations.serviceDate));
      return {
        capacity: capacity
          .map(({ holdGeneration: _, ...day }) => JSON.stringify(day))
          .toSorted(),
        unreleased: { total, days: passes.map(({ days }) => days) },
        withdrawn: withdrawals.withdrawals.map(
          ({ blocker, days, givenAwayDays, isHeldUp }) => ({
            blocker,
            days,
            givenAwayDays,
            isHeldUp,
          })
        ),
        states,
      };
    }).pipe(Effect.provide(services))
  );
};

describe.skipIf(!stored)("renaming every stored failure code", () => {
  test.each([
    ["the statuses and sweeps of bookings", readBookings],
    ["the release of expired holds", cleanUpHolds],
    ["what a delivery report settles", reportDeliveries],
    ["how payments are retried and recovered", readPayments],
    ["the days of ended passes and their tables", readPassDays],
  ])("changes nothing about %s", async (_, decide) => {
    const database = requireTestDatabase(renamed);
    await database.pool.query(renameEveryCode).catch((cause) => {
      // The first case installed it.
      if (cause.code !== "42723") throw cause;
    });

    const expected = await decide(requireTestDatabase(stored));
    expect(await decide(database)).toEqual(expected);

    // Every row this case wrote carries only renamed codes.
    const { rows } = await database.pool.query(
      `select failure_code as code from workspace_reservations
       union select fulfillment_failure_code from workspace_reservations
       union select failure_code from payment_attempts`
    );
    const codes = rows.flatMap(({ code }) => code ?? []);
    expect(codes.length).toBeGreaterThan(0);
    expect(codes.every((code) => code.startsWith("renamed-"))).toBe(true);
  });
});
