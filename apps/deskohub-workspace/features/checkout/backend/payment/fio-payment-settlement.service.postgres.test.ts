import { afterAll, describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { DotyposReservationIdSchema } from "@deskohub/dotypos";
import { recordFioManualRefund } from "@deskohub/workspace-backend/features/administration/fio-manual-refund";
import { listFioSettlementsForAccount } from "@deskohub/workspace-backend/features/checkout/backend/repositories/fio-payment-settlement.test-utils";
import { recordedEndOf } from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import { reservationIdForOrder } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { eq } from "drizzle-orm";
import { Effect, Layer, Redacted } from "effect";
import type { WorkspaceDatabase } from "@/db/database.service";
import {
  fioPaymentSettlements,
  latePaymentRecoveries,
  paymentAttempts,
  reservationPaymentWindows,
  workspaceReservations,
} from "@/db/schema";
import { AccountingDocumentSnapshots } from "@/features/accounting/backend/accounting-document-snapshots";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { FioAccounts } from "../fio/fio-accounts.service";
import {
  PaidFulfillmentQueueError,
  PaidFulfillmentQueueService,
} from "../fulfillment/paid-fulfillment-queue.service";
import { FioPaymentSettlementRepository } from "../repositories/fio-payment-settlement.repository";
import { PaymentLifecycleRepository } from "../repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import {
  FioPaymentSettlementService,
  type VerifiedFioMovement,
} from "./fio-payment-settlement.service";
import { LatePaymentRecoveryQueueService } from "./late-payment-recovery-queue.service";

const database = await createWorkspacePostgresSuiteDatabase("fio_settlement");
afterAll(() => database?.close());

const accountKey = "settlement-test-account";
const account = { accountNumber: "1234567890", bankCode: "2010" };
const movement = {
  accountKey,
  movementId: "foreign-credit",
  constantSymbol: null,
  variableSymbol: null,
  referenceStatus: "invalid",
  amount: { _tag: "OtherCurrency", currency: "EUR", decimalAmount: "100.2500" },
  bookingDate: Temporal.PlainDate.from("2026-11-18"),
  observedAt: Temporal.Instant.from("2026-11-19T09:00:00Z"),
} satisfies VerifiedFioMovement;

const runSettlement = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | FioPaymentSettlementService
    | QrPaymentRepository
    | FioPaymentSettlementRepository
    | WorkspaceDatabase
  >,
  fulfillmentQueue: Partial<PaidFulfillmentQueueService["Service"]> = {},
  recoveryQueue: Partial<LatePaymentRecoveryQueueService["Service"]> = {}
) => {
  const databaseLayer = requireTestDatabase(database).layer;
  return Effect.runPromise(
    effect.pipe(
      Effect.provide(
        FioPaymentSettlementService.Default.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              databaseLayer,
              FioPaymentSettlementRepository.Default.pipe(
                Layer.provide(databaseLayer)
              ),
              Layer.mock(FioAccounts, {
                getReceivingAccount: (key) =>
                  key === accountKey
                    ? {
                        accountKey,
                        account,
                        readToken: Redacted.make("synthetic-fio-token"),
                      }
                    : undefined,
                getDefaultReceivingAccount: () => ({ accountKey, ...account }),
                getReceivingAccountDisplay: (key) =>
                  key === accountKey ? { accountKey, ...account } : undefined,
              }),
              QrPaymentRepository.Default.pipe(Layer.provide(databaseLayer)),
              PaymentLifecycleRepository.Default.pipe(
                Layer.provide(
                  Layer.merge(
                    databaseLayer,
                    Layer.mock(AccountingDocumentSnapshots, {})
                  )
                )
              ),
              Layer.mock(PaidFulfillmentQueueService, fulfillmentQueue),
              Layer.mock(LatePaymentRecoveryQueueService, recoveryQueue)
            )
          )
        )
      )
    )
  );
};

describe.skipIf(!database)("verified Fio movement ingress", () => {
  test("retains the original decimal and records an invalid reference at account scope", async () => {
    const rows = await runSettlement(
      Effect.gen(function* () {
        const settlements = yield* FioPaymentSettlementService;
        yield* settlements.recordMovement(movement);
        return yield* listFioSettlementsForAccount({ accountKey });
      })
    );

    expect(rows).toMatchObject([
      {
        movementId: "foreign-credit",
        orderId: null,
        paymentAttemptId: null,
        variableSymbol: null,
        currency: "EUR",
        amountValue: null,
        decimalAmount: "100.2500",
        bookingDate: "2026-11-18",
        disposition: "discrepancy",
        discrepancyReason: "reference_invalid",
      },
    ]);
  });

  test("keeps unmatched card payouts out of settlement evidence and the staff queue", async () => {
    const ignoredPayouts = [
      { movementId: "payout-unmatched", variableSymbol: "966220031" },
      { movementId: "payout-absent", variableSymbol: null },
      { movementId: "payout-invalid", variableSymbol: "invalid" },
    ];
    const otherTransfer = {
      ...movement,
      movementId: "unmatched-other-constant-symbol",
      constantSymbol: "0308",
      variableSymbol: "966220032",
    };
    const { accountRows, staffRows } = await runSettlement(
      Effect.gen(function* () {
        const settlements = yield* FioPaymentSettlementService;
        yield* settlements.recordMovement(otherTransfer);
        for (const payout of ignoredPayouts) {
          yield* settlements.recordMovement({
            accountKey,
            ...payout,
            constantSymbol: "0558",
            amount: { _tag: "CZK", minorUnits: 10_000 },
            bookingDate: movement.bookingDate,
            observedAt: movement.observedAt,
          });
        }
        const staffRepository = yield* FioPaymentSettlementRepository;
        return {
          accountRows: yield* listFioSettlementsForAccount({ accountKey }),
          staffRows: yield* staffRepository.listForStaff({ kind: "unmatched" }),
        };
      })
    );

    const recordedTransfer = expect.objectContaining({
      movementId: otherTransfer.movementId,
      discrepancyReason: "reference_unmatched",
    });
    for (const rows of [accountRows, staffRows]) {
      expect(rows).toContainEqual(recordedTransfer);
      for (const { movementId } of ignoredPayouts) {
        expect(rows).not.toContainEqual(
          expect.objectContaining({ movementId })
        );
      }
    }
  });

  test("ignores movements from an unconfigured receiving account", async () => {
    const unconfiguredAccount = "other-settlement-test-account";
    const rows = await runSettlement(
      Effect.gen(function* () {
        const settlements = yield* FioPaymentSettlementService;
        yield* settlements.recordMovement({
          ...movement,
          accountKey: unconfiguredAccount,
        });
        return yield* listFioSettlementsForAccount({
          accountKey: unconfiguredAccount,
        });
      })
    );

    expect(rows).toEqual([]);
  });

  test("keeps a single immutable evidence row when an overlapping poll repeats a movement", async () => {
    const replayed = { ...movement, movementId: "overlapping-credit" };
    const rows = await runSettlement(
      Effect.gen(function* () {
        const settlements = yield* FioPaymentSettlementService;
        yield* Effect.all(
          [
            settlements.recordMovement(replayed),
            settlements.recordMovement(replayed),
          ],
          { concurrency: 2 }
        );
        yield* settlements.recordMovement({
          ...replayed,
          amount: { _tag: "CZK", minorUnits: 75 },
          observedAt: movement.observedAt.add({ hours: 4 }),
        });
        const evidence = yield* listFioSettlementsForAccount({ accountKey });
        return evidence.filter((row) => row.movementId === replayed.movementId);
      })
    );

    expect(rows).toMatchObject([
      {
        currency: "EUR",
        decimalAmount: "100.2500",
        observedAt: movement.observedAt,
      },
    ]);
  });

  test("retries a failed fulfillment publication after the final payable attempt settles", async () => {
    const { orderId, variableSymbol } = await createQrReservation();
    const credit = {
      accountKey,
      movementId: "winner-credit",
      constantSymbol: "0558",
      variableSymbol,
      amount: { _tag: "CZK", minorUnits: 14_500 },
      bookingDate: movement.bookingDate,
      observedAt: movement.observedAt,
    } satisfies VerifiedFioMovement;
    const publications: string[] = [];
    const fulfillmentQueue: Partial<PaidFulfillmentQueueService["Service"]> = {
      enqueue: ({ orderId: reservationId }) => {
        publications.push(reservationId);
        return publications.length === 1
          ? Effect.fail(
              new PaidFulfillmentQueueError({ message: "Queue offline" })
            )
          : Effect.void;
      },
    };
    const publishCredit = Effect.flatMap(
      FioPaymentSettlementService,
      (settlements) => settlements.recordMovement(credit)
    );

    const firstPublication = await runSettlement(
      Effect.exit(publishCredit),
      fulfillmentQueue
    );
    expect(firstPublication._tag).toBe("Failure");
    const recorded = await runSettlement(
      Effect.flatMap(FioPaymentSettlementService, (settlements) =>
        settlements.listForOrder(orderId)
      )
    );
    expect(recorded).toMatchObject([
      {
        movementId: "winner-credit",
        disposition: "winner",
        amountValue: 14_500,
      },
    ]);

    const hasPayable = await runSettlement(
      Effect.flatMap(QrPaymentRepository, (qr) =>
        qr.hasPayableAttempts(accountKey)
      )
    );
    expect(hasPayable).toBe(false);
    await runSettlement(
      Effect.flatMap(FioPaymentSettlementService, (settlements) =>
        settlements.retryPendingDispatch(accountKey)
      ),
      fulfillmentQueue
    );
    expect(publications).toEqual([orderId, orderId]);

    await runSettlement(
      Effect.gen(function* () {
        const settlements = yield* FioPaymentSettlementService;
        yield* settlements.recordMovement({
          ...credit,
          movementId: "duplicate-credit",
        });
        yield* settlements.recordMovement({
          ...credit,
          movementId: "short-credit",
          amount: { _tag: "CZK", minorUnits: 500 },
        });
        yield* settlements.recordMovement({
          ...credit,
          movementId: "unknown-reference",
          constantSymbol: null,
          variableSymbol: "1111111111",
        });
        const linked = yield* settlements.listForOrder(orderId);
        expect(linked).toMatchObject([
          {
            movementId: "short-credit",
            disposition: "refund_required",
            discrepancyReason: "amount_mismatch",
          },
          { movementId: "duplicate-credit", disposition: "refund_required" },
          { movementId: "winner-credit", disposition: "winner" },
        ]);
        const staffRepository = yield* FioPaymentSettlementRepository;
        const staffRefunds = yield* staffRepository.listForStaff({
          kind: "refund_required",
        });
        expect(
          staffRefunds.some(
            (row) =>
              row.orderId === orderId && row.movementId === "duplicate-credit"
          )
        ).toBe(true);
        const staffUnmatched = yield* staffRepository.listForStaff({
          kind: "unmatched",
        });
        expect(staffUnmatched.length).toBeGreaterThan(0);
        expect(
          staffUnmatched.every(
            (row) => row.orderId === null && row.disposition === "discrepancy"
          )
        ).toBe(true);

        const unlinked = yield* listFioSettlementsForAccount({
          accountKey,
          unlinkedOnly: true,
        });
        expect(unlinked).toContainEqual(
          expect.objectContaining({
            movementId: "unknown-reference",
            discrepancyReason: "reference_unmatched",
          })
        );
        expect(
          unlinked.every(
            (row) => row.orderId === null && row.disposition === "discrepancy"
          )
        ).toBe(true);

        const refund = requireValue(
          linked.find((row) => row.movementId === "duplicate-credit"),
          "duplicate credit"
        );
        const recordRefund = recordedEndOf(
          "AdminPayments.recordFioManualRefund",
          recordFioManualRefund(refund.id)
        );
        expect(yield* recordRefund).toEqual({ outcome: "succeeded" });
        expect(yield* recordRefund).toEqual({ outcome: "replayed" });
        const unmatched = requireValue(
          unlinked.find(({ movementId }) => movementId === "unknown-reference"),
          "unmatched credit"
        );
        const recordReturn = recordedEndOf(
          "AdminPayments.recordFioManualRefund",
          recordFioManualRefund(unmatched.id)
        );
        expect(yield* recordReturn).toEqual({ outcome: "succeeded" });
        expect(yield* recordReturn).toEqual({ outcome: "replayed" });
        const { refundedAt } = requireValue(
          (yield* settlements.listForOrder(orderId)).find(
            ({ id }) => id === refund.id
          ),
          "refunded credit"
        );
        assert(refundedAt, "Expected the refund's time");
        const recordedRefund = yield* settlements.markManualRefunded(
          refund.id,
          refundedAt.add({ hours: 1 })
        );
        expect(recordedRefund).toMatchObject({
          disposition: "refunded",
          refundedAt,
        });
      })
    );
  });

  test("finds linked mismatches before pagination and records only positive receipts once", async () => {
    const { orderId, variableSymbol } = await createQrReservation("1234567891");
    const czk = (minorUnits: number) => ({ _tag: "CZK", minorUnits }) as const;
    const eur = (decimalAmount: string) => ({
      ...movement.amount,
      decimalAmount,
    });
    const cases = [
      ["short", czk(500), "amount_mismatch"],
      ["over", czk(15_000), "amount_mismatch"],
      ["foreign", eur("0.002500"), "currency_mismatch"],
      ["zero", czk(0), null],
      ["debit", czk(-500), null],
      ["foreign-zero", eur("0.0000"), null],
      ["foreign-debit", eur("-0.50"), null],
    ] as const;

    await runSettlement(
      Effect.gen(function* () {
        const service = yield* FioPaymentSettlementService;
        const repository = yield* FioPaymentSettlementRepository;
        for (const [movementId, amount] of cases) {
          yield* service.recordMovement({
            ...movement,
            movementId,
            amount,
            variableSymbol,
          });
        }
        const evidence = yield* listFioSettlementsForAccount({ accountKey });

        // A newer page of unrelated receipts must not hide these credits.
        const { db } = requireTestDatabase(database);
        yield* db.insert(fioPaymentSettlements).values(
          Array.from({ length: 100 }, (_, index) => ({
            id: `ffffffff-ffff-7fff-8fff-${String(index).padStart(12, "0")}`,
            accountKey: "unrelated-account",
            movementId: `unmatched-${index}`,
            amountValue: 1,
            currency: "CZK",
            bookingDate: "2026-11-18",
            observedAt: movement.observedAt,
            disposition: "discrepancy" as const,
            discrepancyReason: "reference_absent" as const,
          }))
        );
        const queue = () =>
          repository.listForStaff({ kind: "refund_required" });
        const pending = yield* queue();
        const refundedAt = movement.observedAt.add({ hours: 2 });
        for (const [movementId, amount, reason] of cases) {
          const row = requireValue(
            evidence.find((item) => item.movementId === movementId),
            movementId
          );
          const listed = pending.find((item) => item.id === row.id);
          if (!reason) {
            expect(listed).toBeUndefined();
            expect(
              yield* service.markManualRefunded(row.id, refundedAt)
            ).toBeNull();
            continue;
          }
          expect(row).toMatchObject({
            disposition: "discrepancy",
            discrepancyReason: reason,
          });
          expect(listed).toMatchObject({
            orderId,
            disposition: "refund_required",
            discrepancyReason: reason,
            refundTargetValue: null,
            ...(amount._tag === "CZK"
              ? { amountValue: amount.minorUnits }
              : { decimalAmount: amount.decimalAmount, currency: "EUR" }),
          });
          const [first, retry] = yield* Effect.all(
            [
              service.markManualRefunded(row.id, refundedAt),
              service.markManualRefunded(row.id, refundedAt.add({ hours: 1 })),
            ],
            { concurrency: 2 }
          );
          const recordedAt = requireValue(first?.refundedAt, "recorded time");
          expect([
            refundedAt.toString(),
            refundedAt.add({ hours: 1 }).toString(),
          ]).toContain(recordedAt.toString());
          expect(first).toMatchObject({
            ...row,
            disposition: "refunded",
            discrepancyReason: null,
            refundedAt: recordedAt,
          });
          expect(retry?.refundedAt?.toString()).toBe(
            first?.refundedAt?.toString()
          );
          expect(retry).toEqual(first);
          const completed = yield* service.listForOrder(orderId);
          expect(completed.find((item) => item.id === row.id)).toMatchObject({
            disposition: "refunded",
            discrepancyReason: reason,
            refundedAt: first?.refundedAt,
          });
        }
        expect((yield* queue()).some((row) => row.orderId === orderId)).toBe(
          false
        );
        yield* service.recordMovement({
          ...movement,
          variableSymbol,
          movementId: "exact-after-mismatch",
          amount: czk(14_500),
        });
        expect(yield* service.listForOrder(orderId)).toContainEqual(
          expect.objectContaining({
            movementId: "exact-after-mismatch",
            disposition: "winner",
          })
        );
      }),
      { enqueue: () => Effect.void }
    );
  });

  test("records the return of a credit that belongs to no order once, and keeps it listed", async () => {
    const returned = { ...movement, movementId: "returned-unmatched-credit" };
    const debit = {
      ...movement,
      movementId: "unmatched-debit",
      amount: { ...movement.amount, decimalAmount: "-100.2500" },
    };
    await runSettlement(
      Effect.gen(function* () {
        const service = yield* FioPaymentSettlementService;
        const repository = yield* FioPaymentSettlementRepository;
        yield* service.recordMovement(returned);
        yield* service.recordMovement(debit);
        const listed = (movementId: string) =>
          repository
            .listForStaff({
              kind: "unmatched",
              // Skips the page of unrelated receipts another test adds.
              beforeId: "ffffffff-ffff-7fff-8fff-000000000000",
            })
            .pipe(
              Effect.map((rows) =>
                requireValue(
                  rows.find((row) => row.movementId === movementId),
                  movementId
                )
              )
            );
        const credit = yield* listed(returned.movementId);
        expect(credit).toMatchObject({ canRecordRefund: true });
        expect(yield* listed(debit.movementId)).toMatchObject({
          canRecordRefund: false,
        });

        const at = movement.observedAt.add({ hours: 1 });
        const [first, second] = yield* Effect.all(
          [
            service.markManualRefunded(credit.id, at),
            service.markManualRefunded(credit.id, at.add({ hours: 1 })),
          ],
          { concurrency: 2 }
        );
        expect(first).toMatchObject({ disposition: "refunded", orderId: null });
        expect(second).toEqual(first);
        // The other member of staff sees that it went back.
        expect(yield* listed(returned.movementId)).toMatchObject({
          disposition: "refunded",
          canRecordRefund: false,
          refundedAt: first?.refundedAt,
        });
        const { id } = yield* listed(debit.movementId);
        expect(yield* service.markManualRefunded(id, at)).toBeNull();

        // Another poll of the same transfer doesn't open it again.
        yield* service.recordMovement(returned);
        expect(yield* listed(returned.movementId)).toMatchObject({
          disposition: "refunded",
        });
      })
    );
  });

  test.each(["pending", "processing"] as const)(
    "sends a late payment to recovery again while its recovery is %s",
    async (state) => {
      const { attemptId, orderId } = await createQrReservation(
        state === "pending" ? "1234567892" : "1234567893"
      );
      const { db } = requireTestDatabase(database);
      const movementId = `recovering-${state}`;
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* db.insert(latePaymentRecoveries).values({
            paymentAttemptId: attemptId,
            workspaceReservationId: reservationIdForOrder(orderId),
            originalDotyposReservationId: DotyposReservationIdSchema.make(
              `original-${state}`
            ),
            state,
            verifiedPaidAt: movement.observedAt,
            claimedAt: state === "processing" ? movement.observedAt : null,
            providerOperationId: movementId,
          });
          yield* db.insert(fioPaymentSettlements).values({
            orderId,
            paymentAttemptId: attemptId,
            accountKey,
            movementId,
            variableSymbol: "1234567892",
            amountValue: 14_500,
            currency: "CZK",
            bookingDate: "2026-11-18",
            observedAt: movement.observedAt,
            disposition: "recovery_pending",
          });
        })
      );
      const enqueued: string[] = [];
      await runSettlement(
        Effect.flatMap(FioPaymentSettlementService, (settlements) =>
          settlements.retryPendingDispatch(accountKey)
        ),
        { enqueue: () => Effect.void },
        {
          enqueue: ({ paymentAttemptId }) =>
            Effect.sync(() => {
              enqueued.push(paymentAttemptId);
            }),
        }
      );
      expect(enqueued).toContain(attemptId);
    }
  );
});

const createQrReservation = (variableSymbol = "1234567890") => {
  const db = requireTestDatabase(database).db;
  return Effect.runPromise(
    Effect.gen(function* () {
      const reservation = yield* workspaceFixtures(db).reservation({
        stage: { reservation: "held", payment: "pending" },
        at: movement.observedAt,
      });
      const orderId = standaloneReservationOrderId(reservation.id);
      const [insertedAttempt] = yield* db
        .insert(paymentAttempts)
        .values({
          orderId,
          workspaceReservationId: reservation.id,
          provider: "fio",
          providerOrderId: variableSymbol,
          state: "pending",
          currency: "CZK",
          amountValue: 14_500,
          amountExponent: 2,
        })
        .returning();
      const attempt = requireValue(insertedAttempt, "inserted Fio attempt");
      yield* db
        .update(workspaceReservations)
        .set({ activePaymentAttemptId: attempt.id })
        .where(eq(workspaceReservations.id, reservation.id));
      yield* db.insert(reservationPaymentWindows).values({
        orderId,
        accountKey,
        qrAttemptId: attempt.id,
        expiresAt: movement.observedAt.add({ minutes: 30 }),
      });
      return { attemptId: attempt.id, orderId, variableSymbol };
    })
  );
};
