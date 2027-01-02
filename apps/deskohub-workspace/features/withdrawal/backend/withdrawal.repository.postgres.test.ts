import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import { prepareReservationWithdrawal } from "@deskohub/workspace-backend/features/reservation/backend/reservation-withdrawal-contracts";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { Effect, Layer, Option } from "effect";
import type { CustomerAccountId } from "@/features/account/customer-account";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@/features/reservation/persistence-contracts";
import type { Money } from "@/shared/money/money";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  WithdrawalRepository,
  withdrawalSettlementSteps,
} from "./withdrawal.repository";

// claimDue takes the oldest withdrawals across all customers.
const testDatabase =
  await createWorkspacePostgresSuiteDatabase("withdrawal_retries");
afterAll(() => testDatabase?.close());

describe.skipIf(!testDatabase)(
  "WithdrawalRepository on disposable Postgres",
  () => {
    if (!testDatabase) return;

    const withdrawals = WithdrawalRepository.Default.pipe(
      Layer.provide(testDatabase.layer)
    );
    const reservations = WorkspaceReservationRepository.Default.pipe(
      Layer.provide(testDatabase.layer)
    );

    const run = <A, E>(
      operation: (
        repository: typeof WithdrawalRepository.Service
      ) => Effect.Effect<A, E>
    ) =>
      Effect.runPromise(
        Effect.gen(function* () {
          return yield* operation(yield* WithdrawalRepository);
        }).pipe(Effect.provide(withdrawals))
      );

    const paid: Money = { value: 300_000, exponent: 2, currency: "CZK" };

    const newWithdrawal = async (
      submittedAt = Temporal.Now.instant().round("millisecond"),
      existingAccountId?: CustomerAccountId
    ) => {
      const accountId =
        existingAccountId ??
        (await Effect.runPromise(
          workspaceFixtures(testDatabase.db).customerAccount()
        ));
      const { id: contractId } = await Effect.runPromise(
        workspaceFixtures(testDatabase.db).reservation({
          author: accountId,
          stage: {
            reservation: "confirmed",
            payment: "paid",
            fulfillment: "fulfilled",
          },
        })
      );
      return {
        contract: { kind: "reservation" as const, id: contractId },
        accountId,
        locale: "cs-CZ" as const,
        contractLabel: "Office · 10.–12. 1. 2027",
        statementName: "Synthetic Customer",
        submittedAt,
        periodEndsAt: submittedAt.add({ hours: 24 * 14 }),
        paidAmount: paid,
        refundAmount: { ...paid, value: 200_000 },
        refundBasis: {
          kind: "partial" as const,
          unit: "day" as const,
          unstarted: 2,
          total: 3,
        },
        prepareContract: prepareReservationWithdrawal(contractId),
      };
    };

    const claimAsOperator = (id: WorkspaceReservationId) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const repository = yield* WorkspaceReservationRepository;
          return yield* repository.claimRequestedCancellation({
            cause: "operator",
            id,
            staleCancellingBefore: Temporal.Now.instant(),
          });
        }).pipe(Effect.provide(reservations))
      );

    test("serializes operator cancellation and recording a withdrawal", async () => {
      const withdrawn = await newWithdrawal();
      await run((repository) => repository.record(withdrawn));
      expect(await claimAsOperator(withdrawn.contract.id)).toBeNull();

      const operatorClaimed = await newWithdrawal();
      expect(await claimAsOperator(operatorClaimed.contract.id)).toMatchObject({
        reservationState: "cancelling",
        cancellationCause: "operator",
      });
      expect(
        await run((repository) =>
          repository
            .record(operatorClaimed)
            .pipe(
              Effect.catchTag("WithdrawalContractChangedError", () =>
                Effect.succeed("changed")
              )
            )
        )
      ).toBe("changed");
    });

    test("records one withdrawal per contract, claimed by its request", async () => {
      const withdrawal = await newWithdrawal();
      const first = await run((repository) => repository.record(withdrawal));
      const second = await run((repository) =>
        repository.record({
          ...withdrawal,
          submittedAt: withdrawal.submittedAt.add({ minutes: 1 }),
        })
      );

      expect(first.recorded).toBe(true);
      expect(second).toMatchObject({
        recorded: false,
        withdrawal: { id: first.withdrawal.id },
      });
      expect(first.withdrawal).toMatchObject({
        contract: withdrawal.contract,
        refundAmount: withdrawal.refundAmount,
        refundBasis: withdrawal.refundBasis,
        stepRetries: {
          receipt: { attempts: 0, failureCode: null, retryAt: null },
          operator_notice: { attempts: 0, failureCode: null, retryAt: null },
          contract_cancellation: {
            attempts: 0,
            failureCode: null,
            retryAt: null,
          },
        },
        settledAt: null,
      });
      expect(
        first.withdrawal.settlementClaimedAt?.equals(withdrawal.submittedAt)
      ).toBe(true);
      expect(
        await run((repository) =>
          repository.listWithdrawnContractIds({
            kind: "reservation",
            contractIds: [withdrawal.contract.id, "reservation-unknown"],
          })
        )
      ).toEqual(new Set([withdrawal.contract.id]));
    });

    test.each([
      ["on time", 0],
      ["on a clock behind the recording's", 5],
    ])(
      "gives the recording's claim to one of several runs at once, %s",
      async (_, minutesAhead) => {
        const withdrawal = await newWithdrawal(
          Temporal.Now.instant()
            .round("millisecond")
            .add({ minutes: minutesAhead })
        );
        await run((repository) => repository.record(withdrawal));
        const take = () =>
          run((repository) => repository.takeRecordingClaim(withdrawal));

        const taken = (
          await Promise.all([take(), take(), take(), take()])
        ).filter(Option.isSome);
        expect(taken).toHaveLength(1);
        const winner = taken[0]?.value;
        const claimedAt = winner?.settlementClaimedAt;
        if (!claimedAt) throw new Error("The winner holds no claim");
        // A run that compares the claim with the recording's sees it taken.
        expect(
          Temporal.Instant.compare(claimedAt, withdrawal.submittedAt)
        ).toBeGreaterThan(0);
        expect(await take()).toEqual(Option.none());

        // The winner's claim fences its steps, and nobody else's does.
        const markReceipt = (at: Temporal.Instant) =>
          run((repository) =>
            repository.markStepDone({
              id: winner.id,
              claimedAt: at,
              step: "receipt",
              doneAt: Temporal.Now.instant(),
            })
          );
        expect(await markReceipt(withdrawal.submittedAt)).toBe(false);
        expect(await markReceipt(claimedAt)).toBe(true);
      }
    );

    test("passes a claim on to one holder, which can put the recording's back", async () => {
      const withdrawal = await newWithdrawal();
      const { withdrawal: recorded } = await run((repository) =>
        repository.record(withdrawal)
      );
      const { id, submittedAt } = recorded;
      const takeOver = async (claimedAt: Temporal.Instant) => {
        const taken = await Promise.all(
          [0, 1, 2].map(() =>
            run((repository) => repository.takeOverClaim({ id, claimedAt }))
          )
        );
        const winners = taken.flatMap((claimed) =>
          Option.isSome(claimed) ? [claimed.value.settlementClaimedAt] : []
        );
        expect(winners).toHaveLength(1);
        const [winner] = winners;
        if (!winner) throw new Error("The winner holds no claim");
        return winner;
      };
      const held = async () =>
        Option.getOrThrow(
          await run((repository) =>
            repository.findByContract(withdrawal.contract)
          )
        ).settlementClaimedAt;

      const requests = await takeOver(submittedAt);
      const workers = await takeOver(requests);
      const claims = [submittedAt, requests, workers];
      expect(new Set(claims.map(String)).size).toBe(3);

      // The request lost its claim to the worker, so it can't put it back.
      await run((repository) =>
        repository.returnClaim({ id, claimedAt: requests, submittedAt })
      );
      expect(await held()).toEqual(workers);
      await run((repository) =>
        repository.returnClaim({ id, claimedAt: workers, submittedAt })
      );
      expect(await held()).toEqual(submittedAt);

      for (const step of withdrawalSettlementSteps) {
        await run((repository) =>
          repository.markStepDone({
            id,
            claimedAt: submittedAt,
            step,
            doneAt: Temporal.Now.instant(),
          })
        );
      }
      await run((repository) =>
        repository.markSettled({
          id,
          claimedAt: submittedAt,
          settledAt: Temporal.Now.instant(),
        })
      );
      expect(
        await run((repository) =>
          repository.takeOverClaim({ id, claimedAt: submittedAt })
        )
      ).toEqual(Option.none());
    });

    test("fences steps by the claim and retries a failed step once it is due", async () => {
      const withdrawal = await newWithdrawal();
      const { withdrawal: recorded } = await run((repository) =>
        repository.record(withdrawal)
      );
      const claim = { id: recorded.id, claimedAt: withdrawal.submittedAt };

      expect(
        await run((repository) =>
          repository.markStepDone({
            ...claim,
            step: "receipt",
            doneAt: Temporal.Now.instant(),
          })
        )
      ).toBe(true);
      const nextSettlementAt = Temporal.Now.instant()
        .add({ minutes: 5 })
        .round("millisecond");
      expect(
        await run((repository) =>
          repository.recordStepFailure({
            ...claim,
            step: "contract_cancellation",
            failureCode: "reservation_dotypos_failed",
            retryAt: nextSettlementAt,
          })
        )
      ).toBe(true);
      await run((repository) =>
        repository.deferSettlement({ ...claim, nextSettlementAt })
      );
      expect(
        await run((repository) =>
          repository.recordStepFailure({
            ...claim,
            step: "receipt",
            failureCode: "receipt_send_failed",
            retryAt: nextSettlementAt,
          })
        )
      ).toBe(false);
      // The released claim no longer fences anything.
      expect(
        await run((repository) =>
          repository.markStepDone({
            ...claim,
            step: "contract_cancellation",
            doneAt: Temporal.Now.instant(),
          })
        )
      ).toBe(false);

      const notYet = await run((repository) =>
        repository.claimDue({
          now: Temporal.Now.instant(),
          staleClaimBefore: Temporal.Now.instant().subtract({ minutes: 10 }),
          limit: 100,
        })
      );
      expect(notYet.map(({ id }) => id)).not.toContain(recorded.id);

      const later = nextSettlementAt.add({ seconds: 1 });
      const due = await run((repository) =>
        repository.claimDue({
          now: later,
          staleClaimBefore: later.subtract({ minutes: 10 }),
          limit: 100,
        })
      );
      const retried = due.find(({ id }) => id === recorded.id);
      expect(retried).toMatchObject({
        contractCancelledAt: null,
        stepRetries: {
          receipt: { attempts: 0, failureCode: null },
          contract_cancellation: {
            attempts: 1,
            failureCode: "reservation_dotypos_failed",
          },
        },
      });
      expect(
        retried?.stepRetries.contract_cancellation.retryAt?.equals(
          nextSettlementAt
        )
      ).toBe(true);
      expect(retried?.receiptSentAt).not.toBeNull();
      expect(retried?.statementName).toBe(withdrawal.statementName);

      if (!retried?.settlementClaimedAt) throw new Error("Not claimed again.");
      const retryClaim = {
        id: recorded.id,
        claimedAt: retried.settlementClaimedAt,
      };
      expect(
        await run((repository) =>
          repository.markStepDone({
            ...retryClaim,
            step: "operator_notice",
            doneAt: later,
          })
        )
      ).toBe(true);
      expect(
        await run((repository) =>
          repository.findByContract(withdrawal.contract)
        )
      ).toMatchObject({
        _tag: "Some",
        value: { statementName: null, contractCancelledAt: null },
      });
      expect(
        await run((repository) =>
          repository.markStepDone({
            ...retryClaim,
            step: "contract_cancellation",
            doneAt: later,
          })
        )
      ).toBe(true);
      await run((repository) =>
        repository.markSettled({ ...retryClaim, settledAt: later })
      );
      const settled = await run((repository) =>
        repository.findByContract(withdrawal.contract)
      );
      expect(settled).toMatchObject({
        _tag: "Some",
        value: {
          settlementClaimedAt: null,
          statementName: null,
          stepRetries: {
            contract_cancellation: {
              attempts: 1,
              failureCode: null,
              retryAt: null,
            },
          },
        },
      });
    });

    test("claims one contract's withdrawal now, making its waiting steps due", async () => {
      const withdrawal = await newWithdrawal();
      const other = await newWithdrawal();
      const { withdrawal: recorded } = await run((repository) =>
        repository.record(withdrawal)
      );
      const { withdrawal: otherRecorded } = await run((repository) =>
        repository.record(other)
      );
      const claim = { id: recorded.id, claimedAt: withdrawal.submittedAt };
      const retryAt = Temporal.Now.instant()
        .add({ hours: 6 })
        .round("millisecond");
      await run((repository) =>
        repository.recordStepFailure({
          ...claim,
          step: "contract_cancellation",
          failureCode: "reservation_dotypos_unavailable",
          retryAt,
        })
      );
      await run((repository) =>
        repository.deferSettlement({ ...claim, nextSettlementAt: retryAt })
      );

      const now = Temporal.Now.instant().round("millisecond");
      const claimNow = async (
        at: Temporal.Instant,
        contract = withdrawal.contract
      ) =>
        run((repository) =>
          repository.claimNow({
            contract,
            now: at,
            staleClaimBefore: at.subtract({ minutes: 10 }),
          })
        );

      const claimed = Option.getOrThrow(await claimNow(now));
      expect(claimed).toMatchObject({
        claimed: true,
        withdrawal: {
          id: recorded.id,
          stepRetries: {
            contract_cancellation: {
              attempts: 1,
              failureCode: "reservation_dotypos_unavailable",
              retryAt: null,
            },
          },
        },
      });
      expect(claimed.withdrawal.settlementClaimedAt?.equals(now)).toBe(true);

      // A live claim holds; the other contract's withdrawal is untouched.
      const again = Option.getOrThrow(await claimNow(now.add({ minutes: 1 })));
      expect(again.claimed).toBe(false);
      const untouched = await run((repository) =>
        repository.findByContract(other.contract)
      );
      expect(Option.getOrThrow(untouched)).toEqual(otherRecorded);

      // A stale claim is taken over.
      const stale = Option.getOrThrow(await claimNow(now.add({ minutes: 11 })));
      expect(stale.claimed).toBe(true);
      const staleClaimedAt = stale.withdrawal.settlementClaimedAt;
      if (!staleClaimedAt) throw new Error("Not claimed again.");
      const staleClaim = { id: recorded.id, claimedAt: staleClaimedAt };
      for (const step of withdrawalSettlementSteps) {
        await run((repository) =>
          repository.markStepDone({ ...staleClaim, step, doneAt: now })
        );
      }
      await run((repository) =>
        repository.markSettled({ ...staleClaim, settledAt: now })
      );
      const settled = Option.getOrThrow(
        await claimNow(now.add({ minutes: 30 }))
      );
      expect(settled.claimed).toBe(false);
      expect(settled.withdrawal.settledAt).not.toBeNull();

      const missing = await claimNow(now, {
        kind: "reservation",
        id: workspaceReservationIdSchema.make("missing-reservation"),
      });
      expect(Option.isNone(missing)).toBe(true);
    });

    test("lists an account's withdrawals for its data export, oldest first", async () => {
      const older = await newWithdrawal(
        Temporal.Now.instant().subtract({ hours: 1 }).round("millisecond")
      );
      const { withdrawal: recordedOlder } = await run((repository) =>
        repository.record(older)
      );
      const olderClaim = { id: recordedOlder.id, claimedAt: older.submittedAt };
      for (const step of withdrawalSettlementSteps) {
        await run((repository) =>
          repository.markStepDone({
            ...olderClaim,
            step,
            doneAt: Temporal.Now.instant(),
          })
        );
      }
      await run((repository) =>
        repository.markSettled({
          ...olderClaim,
          settledAt: Temporal.Now.instant(),
        })
      );
      const newer = {
        ...(await newWithdrawal(undefined, older.accountId)),
        refundAmount: paid,
        refundBasis: { kind: "full" as const },
      };
      await run((repository) => repository.record(newer));

      const records = await run((repository) =>
        repository.listRecordsForAccount({
          accountId: older.accountId,
          limit: 10,
        })
      );
      expect(
        records.map(({ submittedAt, ...record }) => ({
          ...record,
          submittedAt: submittedAt.toString(),
        }))
      ).toEqual([
        {
          contractKind: "reservation",
          contractId: older.contract.id,
          contractLabel: older.contractLabel,
          submittedAt: older.submittedAt.toString(),
          paidAmount: paid,
          refundAmount: older.refundAmount,
          status: "completed",
        },
        {
          contractKind: "reservation",
          contractId: newer.contract.id,
          contractLabel: newer.contractLabel,
          submittedAt: newer.submittedAt.toString(),
          paidAmount: paid,
          refundAmount: paid,
          status: "processing",
        },
      ]);

      const overLimit = await run((repository) =>
        repository
          .listRecordsForAccount({ accountId: older.accountId, limit: 1 })
          .pipe(Effect.flip)
      );
      expect(overLimit).toMatchObject({ _tag: "ReadLimitExceededError" });
    });
  }
);
