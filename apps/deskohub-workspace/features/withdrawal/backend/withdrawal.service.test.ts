import { EmailServiceError } from "@deskohub/email/backend/service";
import { testEmailAddress } from "@deskohub/test-email";
import "@/shared/polyfills/temporal";

import { describe, expect, spyOn, test } from "bun:test";
import { WithdrawableContractFamilies } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawable-contract-families";
import { WithdrawableContractReaders } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawable-contract-readers";
import {
  ContractCancellationError,
  type WithdrawableContract,
  type WithdrawableContractFamily,
  type WithdrawableContractReader,
  type WithdrawableContractRef,
} from "@deskohub/workspace-backend/features/withdrawal/withdrawable-contract";
import { Effect, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import {
  CustomerAccountContactService,
  CustomerAccountSections,
  HeldCustomerAccount,
} from "@/features/account";
import {
  CustomerAccountAccessError,
  customerAccountIdSchema,
} from "@/features/account/customer-account";
import { orderIdSchema } from "@/features/order";
import { assessReservationWithdrawal } from "@/features/reservation/reservation-withdrawal";
import type { Money } from "@/shared/money/money";
import type { WithdrawalAssessment } from "../withdrawal-assessment";
import {
  type WithdrawalId,
  withdrawalIdSchema,
} from "../withdrawal-identifiers";
import { contractWithdrawalFixture } from "./contract-withdrawal.test-utils";
import {
  type ContractWithdrawal,
  WithdrawalRepository,
  type WithdrawalSettlementStep,
} from "./withdrawal.repository";
import { WithdrawalService } from "./withdrawal.service";
import { WithdrawalEmails } from "./withdrawal-emails.service";
import { WithdrawalRecording } from "./withdrawal-recording";
import { getWithdrawalSettlementStatus } from "./withdrawal-settlement-status";

const accountId = customerAccountIdSchema.make("account-1");
const receiptEmail = testEmailAddress("customer");
const paid: Money = { value: 100_000, exponent: 2, currency: "CZK" };
const contract = { kind: "reservation", id: "reservation-1" } as const;
const input = { accountId, contract, locale: "cs-CZ" } as const;

const withdrawable: WithdrawalAssessment = {
  withdrawable: true,
  refundAmount: { ...paid, value: 66_667 },
  refundBasis: { kind: "partial", unit: "day", unstarted: 2, total: 3 },
  periodEndsAt: Temporal.Instant.from("2027-01-17T00:00:00Z"),
};

type Harness = ReturnType<typeof makeHarness>;

const makeHarness = (options: {
  readonly assessment?: WithdrawalAssessment;
  readonly assess?: WithdrawableContract["assess"];
  readonly paidAmount?: Money;
  readonly contractFound?: boolean;
  /** Failures the family's cancellation answers, in order, before succeeding. */
  readonly cancellationFailures?: ContractCancellationError[];
  /** Runs before a cancellation that then succeeds. */
  readonly beforeCancellation?: () => Effect.Effect<void>;
  readonly receiptFailures?: number;
  readonly operatorNoticeFailures?: number;
  readonly heldUpNoticeFailures?: number;
  readonly contract?: WithdrawableContractRef;
  /** The profile's name; `null` when the profile has none. */
  readonly profileName?: string | null;
}) => {
  const withdrawn = options.contract ?? contract;
  const log: string[] = [];
  /** The customer name each email carried, in sending order. */
  const emailNames: (string | null)[] = [];
  const rows = new Map<WithdrawalId, ContractWithdrawal>();
  const cancellationFailures = [...(options.cancellationFailures ?? [])];
  let receiptFailures = options.receiptFailures ?? 0;
  let operatorNoticeFailures = options.operatorNoticeFailures ?? 0;
  let heldUpNoticeFailures = options.heldUpNoticeFailures ?? 0;
  let accountReadable = true;
  let sequence = 0;

  const find = (claim: { id: WithdrawalId; claimedAt: Temporal.Instant }) => {
    const row = rows.get(claim.id);
    return row?.settlementClaimedAt?.equals(claim.claimedAt) ? row : undefined;
  };
  const update = (id: WithdrawalId, change: Partial<ContractWithdrawal>) => {
    const row = rows.get(id);
    if (row) rows.set(id, { ...row, ...change });
  };
  const replaceClaim = (
    heldAt: Temporal.Instant,
    isNamed: (row: ContractWithdrawal) => boolean
  ) =>
    Effect.sync(() => {
      const row = [...rows.values()].find(
        (candidate) =>
          isNamed(candidate) && candidate.settlementClaimedAt?.equals(heldAt)
      );
      if (!row) return Option.none();
      const claimed = {
        ...row,
        settlementClaimedAt: heldAt.add({ seconds: 1 }),
      };
      rows.set(row.id, claimed);
      return Option.some(claimed);
    });
  const stepColumn = {
    receipt: "receiptSentAt",
    operator_notice: "operatorNotifiedAt",
    contract_cancellation: "contractCancelledAt",
  } as const satisfies Record<
    WithdrawalSettlementStep,
    keyof ContractWithdrawal
  >;

  const repository = Layer.succeed(WithdrawalRepository, {
    findByContract: (ref) =>
      Effect.sync(() =>
        Option.fromNullishOr(
          [...rows.values()].find(
            (row) =>
              row.contract.kind === ref.kind && row.contract.id === ref.id
          )
        )
      ),
    listWithdrawnContractIds: () => Effect.succeed(new Set()),
    record: (withdrawal) =>
      Effect.sync(() => {
        log.push("record");
        const id = withdrawalIdSchema.make(`withdrawal-${++sequence}`);
        const row: ContractWithdrawal = {
          ...withdrawal,
          id,
          receiptSentAt: null,
          operatorNotifiedAt: null,
          contractCancelledAt: null,
          settledAt: null,
          settlementClaimedAt: withdrawal.submittedAt,
          stepRetries: {
            receipt: noRetry,
            operator_notice: noRetry,
            contract_cancellation: noRetry,
          },
        };
        rows.set(id, row);
        return { withdrawal: row, recorded: true };
      }),
    takeRecordingClaim: ({ contract: ref, submittedAt }) =>
      replaceClaim(
        submittedAt,
        (row) => row.contract.kind === ref.kind && row.contract.id === ref.id
      ),
    takeOverClaim: ({ id, claimedAt }) =>
      replaceClaim(claimedAt, (row) => row.id === id),
    returnClaim: ({ submittedAt, ...claim }) =>
      Effect.sync(() => {
        if (find(claim)) update(claim.id, { settlementClaimedAt: submittedAt });
      }),
    claimDue: ({ now }) =>
      Effect.sync(() =>
        [...rows.values()]
          .filter((row) => !row.settledAt && !row.settlementClaimedAt)
          .map((row) => {
            const claimed = { ...row, settlementClaimedAt: now };
            rows.set(row.id, claimed);
            return claimed;
          })
      ),
    claimNow: ({ contract: ref, now }) =>
      Effect.sync(() => {
        const row = [...rows.values()].find(
          (candidate) =>
            candidate.contract.kind === ref.kind &&
            candidate.contract.id === ref.id
        );
        if (!row) return Option.none();
        if (row.settledAt || row.settlementClaimedAt) {
          return Option.some({ withdrawal: row, claimed: false });
        }
        const due = (retry: ContractWithdrawal["stepRetries"]["receipt"]) => ({
          ...retry,
          retryAt: null,
        });
        const claimed: ContractWithdrawal = {
          ...row,
          settlementClaimedAt: now,
          stepRetries: {
            receipt: due(row.stepRetries.receipt),
            operator_notice: due(row.stepRetries.operator_notice),
            contract_cancellation: due(row.stepRetries.contract_cancellation),
          },
        };
        rows.set(row.id, claimed);
        return Option.some({ withdrawal: claimed, claimed: true });
      }),
    markStepDone: (claim) =>
      Effect.sync(() => {
        const row = find(claim);
        if (!row) return false;
        update(claim.id, {
          [stepColumn[claim.step]]: claim.doneAt,
          stepRetries: {
            ...row.stepRetries,
            [claim.step]: {
              ...row.stepRetries[claim.step],
              failureCode: null,
              retryAt: null,
            },
          },
        });
        return true;
      }),
    recordStepFailure: (claim) =>
      Effect.sync(() => {
        const row = find(claim);
        if (!row) return false;
        update(claim.id, {
          stepRetries: {
            ...row.stepRetries,
            [claim.step]: {
              attempts: row.stepRetries[claim.step].attempts + 1,
              failureCode: claim.failureCode,
              retryAt: claim.retryAt,
            },
          },
        });
        return true;
      }),
    markSettled: (claim) =>
      Effect.sync(() => {
        if (!find(claim)) return;
        update(claim.id, {
          settledAt: claim.settledAt,
          settlementClaimedAt: null,
        });
      }),
    deferSettlement: (claim) =>
      Effect.sync(() => {
        if (!find(claim)) return;
        log.push("deferred");
        update(claim.id, { settlementClaimedAt: null });
      }),
  });

  const emails = Layer.succeed(WithdrawalEmails, {
    sendReceipt: (message) =>
      Effect.suspend(() => {
        if (receiptFailures > 0) {
          receiptFailures -= 1;
          log.push("receipt failed");
          return Effect.fail(new EmailServiceError("Resend unavailable"));
        }
        log.push(`receipt to ${message.receiptEmail}`);
        emailNames.push(message.withdrawal.statementName);
        return Effect.void;
      }),
    sendOperatorNotice: (message) =>
      Effect.suspend(() => {
        if (operatorNoticeFailures > 0) {
          operatorNoticeFailures -= 1;
          log.push("operator notice failed");
          return Effect.fail(new EmailServiceError("Resend unavailable"));
        }
        log.push("operator notice");
        emailNames.push(message.withdrawal.statementName);
        return Effect.void;
      }),
    sendHeldUpNotice: ({ customerEmail }) =>
      Effect.suspend(() => {
        if (heldUpNoticeFailures > 0) {
          heldUpNoticeFailures -= 1;
          return Effect.fail(new EmailServiceError("Resend unavailable"));
        }
        log.push(`held-up notice, ${customerEmail._tag}`);
        return Effect.void;
      }),
  });

  const reader: WithdrawableContractReader = {
    kind: withdrawn.kind,
    find: () =>
      Effect.succeed(
        options.contractFound === false
          ? Option.none()
          : Option.some<WithdrawableContract>({
              ref: withdrawn,
              label: "Office · 10.–12. 1. 2027",
              paidAmount: options.paidAmount ?? paid,
              assess:
                options.assess ?? (() => options.assessment ?? withdrawable),
              prepareWithdrawal: ({ periodEndsAt }) =>
                Effect.succeed(Effect.succeed(periodEndsAt)),
            })
      ),
  };

  const family: WithdrawableContractFamily = {
    kind: withdrawn.kind,
    cancel: (cancellation) =>
      Effect.suspend(() => {
        const failure = cancellationFailures.shift();
        if (failure) {
          log.push(`cancel failed: ${failure.code}`);
          return Effect.fail(failure);
        }
        return (options.beforeCancellation?.() ?? Effect.void).pipe(
          Effect.andThen(
            Effect.sync(() => {
              log.push(`cancel refund ${cancellation.refundAmount.value}`);
            })
          )
        );
      }),
  };

  const sections = Layer.mock(CustomerAccountSections, {
    withActiveAccount: (id, section) =>
      accountReadable
        ? section.pipe(
            Effect.provideService(HeldCustomerAccount, {
              accountId: id,
              email: receiptEmail,
            })
          )
        : Effect.fail(
            new CustomerAccountAccessError({ reason: "unavailable" })
          ),
  });

  const contacts = Layer.mock(CustomerAccountContactService, {
    current: Effect.succeed({
      accountId,
      name:
        options.profileName === undefined
          ? "Alex Example"
          : options.profileName,
      email: receiptEmail,
      phone: "+420000000000",
    }),
  });

  const layer = WithdrawalService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        emails,
        Layer.succeed(WithdrawableContractFamilies, { get: () => family }),
        WithdrawalRecording.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(WithdrawableContractReaders, {
                get: () => reader,
              }),
              contacts
            )
          )
        )
      ).pipe(Layer.provideMerge(Layer.mergeAll(repository, sections)))
    )
  );

  const run = <A, E>(
    operation: (service: WithdrawalService["Service"]) => Effect.Effect<A, E>
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* operation(yield* WithdrawalService);
      }).pipe(Effect.provide(layer))
    );

  const runExit = <A, E>(
    operation: (service: WithdrawalService["Service"]) => Effect.Effect<A, E>
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* operation(yield* WithdrawalService);
      }).pipe(Effect.provide(layer), Effect.exit)
    );

  /** Makes the steps' scheduled retries due now, as time passing would. */
  const makeRetriesDue = (steps: readonly WithdrawalSettlementStep[]) => {
    for (const row of rows.values()) {
      const stepRetries = { ...row.stepRetries };
      for (const step of steps) {
        const retry = stepRetries[step];
        if (retry.retryAt) {
          stepRetries[step] = {
            ...retry,
            retryAt: Temporal.Instant.from("2000-01-01T00:00:00Z"),
          };
        }
      }
      rows.set(row.id, { ...row, stepRetries });
    }
  };

  const setAccountReadable = (readable: boolean) => {
    accountReadable = readable;
  };

  const quotedInput = async () => ({
    ...input,
    contract: withdrawn,
    refundTermsKey: (
      await run((service) => service.quote({ ...input, contract: withdrawn }))
    ).refundTermsKey,
  });

  const submitQuoted = async (customerName?: string) => {
    const confirmed = await quotedInput();
    return run((service) =>
      service.withdraw({
        ...confirmed,
        ...(customerName !== undefined && { customerName }),
      })
    );
  };

  return {
    log,
    quotedInput,
    submitQuoted,
    emailNames,
    rows,
    run,
    runExit,
    makeRetriesDue,
    setAccountReadable,
  };
};

const noRetry = { attempts: 0, failureCode: null, retryAt: null } as const;

/** Minutes from now to an instant, rounded. */
const minutesUntil = (instant: Temporal.Instant | null) =>
  instant
    ? Math.round(
        Temporal.Now.instant().until(instant).total({ unit: "minutes" })
      )
    : null;

const onlyRow = (harness: Harness) => {
  const [row] = harness.rows.values();
  if (!row) throw new Error("No withdrawal was recorded.");
  return row;
};

const cancellationFailure = (
  transient: boolean,
  code = "reservation_dotypos_failed"
) =>
  new ContractCancellationError({
    kind: "reservation",
    code,
    transient,
    message: "Dotypos could not cancel the reservation.",
  });

describe("WithdrawalService.withdraw", () => {
  test("requires reconfirmation when the meeting room starts and the refund falls", async () => {
    const startsAt = Temporal.Instant.from("2027-01-10T09:00:00Z");
    const paidAmount = { ...paid, value: 10_000 };
    let now = startsAt.subtract({ seconds: 1 });
    const clock = spyOn(Temporal.Now, "instant").mockImplementation(() => now);
    try {
      const harness = makeHarness({
        paidAmount,
        profileName: null,
        assess: (instant) =>
          assessReservationWithdrawal(
            {
              reservationState: "confirmed",
              paymentState: "paid",
              purpose: "personal",
              confirmationDeliveredAt: startsAt.subtract({ hours: 24 }),
              earlyPerformanceRequested: true,
              paidAmount,
              schedule: {
                kind: "meeting-room",
                startsAt,
                duration: { unit: "hour", amount: 2 },
              },
            },
            instant
          ),
      });
      const originalQuote = await harness.run((service) =>
        service.quote(input)
      );
      expect(originalQuote.refundAmount).toEqual(paidAmount);
      now = startsAt;
      const statement = {
        ...input,
        customerName: "  Sam Typed  ",
        refundTermsKey: originalQuote.refundTermsKey,
      };
      const updatedQuote = await harness.run((service) =>
        service
          .withdraw(statement)
          .pipe(
            Effect.catchTag("WithdrawalRefundChangedError", ({ quote }) =>
              Effect.succeed(quote)
            )
          )
      );
      if (!("refundTermsKey" in updatedQuote)) {
        throw new Error("A stale quote returned a receipt.");
      }
      expect(updatedQuote.refundTermsKey).not.toBe(
        originalQuote.refundTermsKey
      );
      expect(updatedQuote).toMatchObject({
        customerName: null,
        refundAmount: { ...paidAmount, value: 5_000 },
        refundBasis: { kind: "partial", unit: "hour", unstarted: 1, total: 2 },
      });
      expect(harness.rows.size).toBe(0);
      expect(harness.log).toEqual([]);

      const receipt = await harness.run((service) =>
        service.withdraw({
          ...statement,
          refundTermsKey: updatedQuote.refundTermsKey,
        })
      );
      expect(receipt.refundAmount).toEqual(updatedQuote.refundAmount);
      expect(onlyRow(harness).statementName).toBe("Sam Typed");
      expect(
        await harness.run((service) => service.withdraw(statement))
      ).toEqual(receipt);
      expect(await harness.run((service) => service.withdraw(input))).toEqual(
        receipt
      );
      expect(harness.rows.size).toBe(1);
      expect(harness.log).toEqual([
        "record",
        `receipt to ${receiptEmail}`,
        "operator notice",
        "cancel refund 5000",
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  test("records, confirms by email, tells the operator, then cancels", async () => {
    const harness = makeHarness({});
    const receipt = await harness.submitQuoted();

    expect(harness.log).toEqual([
      "record",
      `receipt to ${receiptEmail}`,
      "operator notice",
      "cancel refund 66667",
    ]);
    expect(receipt).toMatchObject({
      refundAmount: { ...paid, value: 66_667 },
      receiptEmail,
    });
    const row = onlyRow(harness);
    expect(receipt.withdrawalId).toBe(row.id);
    expect(receipt.submittedAt.equals(row.submittedAt)).toBe(true);
    expect(row.settledAt).not.toBeNull();
    expect(
      row.receiptSentAt && row.operatorNotifiedAt && row.contractCancelledAt
    ).toBeTruthy();
  });

  test("answers a repeated submission with the recorded receipt and does nothing again", async () => {
    const harness = makeHarness({});
    const first = await harness.submitQuoted();
    const second = await harness.run((service) => service.withdraw(input));

    expect(second.withdrawalId).toBe(first.withdrawalId);
    expect(second.submittedAt.equals(first.submittedAt)).toBe(true);
    expect(harness.log.filter((entry) => entry === "record")).toHaveLength(1);
    expect(
      harness.log.filter((entry) => entry.startsWith("cancel"))
    ).toHaveLength(1);
  });

  test("refuses an initial submission without confirmed refund terms", async () => {
    const harness = makeHarness({});
    const exit = await harness.runExit((service) => service.withdraw(input));

    expect(exit).toMatchObject({
      _tag: "Failure",
      cause: { reasons: [{ error: { reason: "not_withdrawable" } }] },
    });
    expect(harness.rows.size).toBe(0);
    expect(harness.log).toEqual([]);
  });

  test("refuses with the contract's reason and records nothing", async () => {
    const harness = makeHarness({
      assessment: { withdrawable: false, reason: "performance_started" },
    });
    const exit = await harness.runExit((service) => service.withdraw(input));

    expect(exit).toMatchObject({
      _tag: "Failure",
      cause: { reasons: [{ error: { reason: "performance_started" } }] },
    });
    expect(harness.rows.size).toBe(0);
  });

  test("answers a contract the account didn't conclude as not found", async () => {
    const harness = makeHarness({ contractFound: false });
    const exit = await harness.runExit((service) => service.withdraw(input));

    expect(exit).toMatchObject({
      _tag: "Failure",
      cause: { reasons: [{ error: { reason: "not_found" } }] },
    });
  });

  test("retries a transient cancellation failure at once", async () => {
    const harness = makeHarness({
      cancellationFailures: [cancellationFailure(true)],
    });
    await harness.submitQuoted();

    expect(harness.log.slice(-2)).toEqual([
      "cancel failed: reservation_dotypos_failed",
      "cancel refund 66667",
    ]);
    expect(onlyRow(harness).settledAt).not.toBeNull();
  });

  test("keeps the receipt when cancellation fails, and leaves it for the retry", async () => {
    const harness = makeHarness({
      cancellationFailures: [
        cancellationFailure(false, "reservation_invalid_state"),
      ],
    });
    const receipt = await harness.submitQuoted();

    expect(receipt.receiptEmail).toBe(receiptEmail);
    const row = onlyRow(harness);
    expect(row).toMatchObject({
      settledAt: null,
      settlementClaimedAt: null,
      stepRetries: {
        receipt: noRetry,
        operator_notice: noRetry,
        contract_cancellation: {
          attempts: 1,
          failureCode: "reservation_invalid_state",
        },
      },
    });
    expect(minutesUntil(row.stepRetries.contract_cancellation.retryAt)).toBe(5);
    expect(row.receiptSentAt).not.toBeNull();
    expect(row.contractCancelledAt).toBeNull();
    expect(getWithdrawalSettlementStatus(row)).toEqual({
      settlement: "needs_attention",
      failingSteps: [
        {
          step: "contract_cancellation",
          failureCode: "reservation_invalid_state",
        },
      ],
    });
  });

  test("cancels the booking while the receipt keeps failing, and retries the receipt on its own", async () => {
    const harness = makeHarness({ receiptFailures: 3, profileName: null });
    const receipt = await harness.submitQuoted("Sam Typed");

    expect(receipt.receiptEmail).toBe(receiptEmail);
    expect(harness.log).toEqual([
      "record",
      "receipt failed",
      "receipt failed",
      "receipt failed",
      "operator notice",
      "cancel refund 66667",
      "deferred",
    ]);
    const failed = onlyRow(harness);
    expect(failed).toMatchObject({
      settledAt: null,
      receiptSentAt: null,
      stepRetries: {
        receipt: { attempts: 1, failureCode: "receipt_send_failed" },
        operator_notice: noRetry,
        contract_cancellation: noRetry,
      },
    });
    expect(failed.operatorNotifiedAt).not.toBeNull();
    expect(failed.contractCancelledAt).not.toBeNull();
    expect(getWithdrawalSettlementStatus(failed)).toEqual({
      settlement: "needs_attention",
      failingSteps: [{ step: "receipt", failureCode: "receipt_send_failed" }],
    });

    const early = await harness.run((service) =>
      service.settleDue({ limit: 10 })
    );
    expect(early).toEqual({ claimed: 1, settled: 0, failed: 0 });
    expect(harness.log.at(-1)).toBe("deferred");

    harness.makeRetriesDue(["receipt"]);
    const due = await harness.run((service) =>
      service.settleDue({ limit: 10 })
    );
    expect(due).toEqual({ claimed: 1, settled: 1, failed: 0 });
    expect(harness.log.at(-1)).toBe(`receipt to ${receiptEmail}`);
    expect(
      harness.log.filter((entry) => entry.startsWith("cancel"))
    ).toHaveLength(1);
    expect(
      harness.log.filter((entry) => entry === "operator notice")
    ).toHaveLength(1);
    expect(harness.emailNames).toEqual(["Sam Typed", "Sam Typed"]);
    expect(getWithdrawalSettlementStatus(onlyRow(harness))).toEqual({
      settlement: "settled",
      failingSteps: [],
    });
  });

  const pass = {
    kind: "unlimited-pass",
    id: orderIdSchema.make("00000000-0000-4000-8000-000000000001"),
  } as const;
  const heldUpNotices = (harness: Harness) =>
    harness.log.filter((entry) => entry.startsWith("held-up notice"));
  const failAgain = async (harness: Harness, times: number) => {
    for (let attempt = 0; attempt < times; attempt++) {
      harness.makeRetriesDue([
        "receipt",
        "operator_notice",
        "contract_cancellation",
      ]);
      await harness.run((service) => service.settleDue({ limit: 10 }));
    }
  };
  const failures = (count: number) =>
    Array.from({ length: count }, () => cancellationFailure(false));

  test("emails staff once about a pass withdrawal that keeps failing", async () => {
    const harness = makeHarness({
      contract: pass,
      cancellationFailures: failures(12),
    });
    await harness.submitQuoted();
    await failAgain(harness, 3);
    expect(heldUpNotices(harness)).toEqual([]);
    await failAgain(harness, 1);
    expect(heldUpNotices(harness)).toEqual(["held-up notice, Some"]);

    await failAgain(harness, 3);
    for (let press = 0; press < 3; press++)
      await harness.run((service) => service.settleNow(pass));
    expect(heldUpNotices(harness)).toHaveLength(1);
    expect(onlyRow(harness).stepRetries.contract_cancellation.attempts).toBe(
      11
    );
  });

  test("emails staff once when several steps keep failing apart", async () => {
    const harness = makeHarness({
      contract: pass,
      receiptFailures: 100,
      cancellationFailures: failures(12),
    });
    await harness.submitQuoted();
    for (let attempt = 0; attempt < 7; attempt++) {
      harness.makeRetriesDue(["contract_cancellation"]);
      await harness.run((service) => service.settleDue({ limit: 10 }));
      harness.makeRetriesDue(["receipt"]);
      await harness.run((service) => service.settleDue({ limit: 10 }));
    }
    expect(heldUpNotices(harness)).toHaveLength(1);
  });

  test("emails staff even when the customer's account can't be read", async () => {
    const harness = makeHarness({
      contract: pass,
      receiptFailures: 100,
    });
    await harness.submitQuoted();
    harness.setAccountReadable(false);
    await failAgain(harness, 6);
    expect(heldUpNotices(harness)).toEqual(["held-up notice, None"]);
  });

  test("keeps settling a pass withdrawal whose held-up email fails", async () => {
    const harness = makeHarness({
      contract: pass,
      cancellationFailures: failures(5),
      heldUpNoticeFailures: 100,
    });
    await harness.submitQuoted();
    await failAgain(harness, 5);
    expect(heldUpNotices(harness)).toEqual([]);
    expect(onlyRow(harness).settledAt).not.toBeNull();
  });

  test("sends no held-up email for a reservation, which staff see elsewhere", async () => {
    const harness = makeHarness({ cancellationFailures: failures(12) });
    await harness.submitQuoted();
    await failAgain(harness, 8);
    expect(heldUpNotices(harness)).toEqual([]);
  });

  test("keeps each failing email on its own attempts and backoff", async () => {
    const harness = makeHarness({
      receiptFailures: 3,
      operatorNoticeFailures: 6,
    });
    await harness.submitQuoted();
    expect(onlyRow(harness).contractCancelledAt).not.toBeNull();
    expect(
      getWithdrawalSettlementStatus(onlyRow(harness)).failingSteps
    ).toEqual([
      { step: "receipt", failureCode: "receipt_send_failed" },
      { step: "operator_notice", failureCode: "operator_notice_failed" },
    ]);

    harness.makeRetriesDue(["receipt"]);
    await harness.run((service) => service.settleDue({ limit: 10 }));
    const receiptSent = onlyRow(harness);
    expect(receiptSent.receiptSentAt).not.toBeNull();
    expect(receiptSent.stepRetries.receipt.failureCode).toBeNull();
    expect(receiptSent.stepRetries.operator_notice.attempts).toBe(1);
    expect(
      harness.log.filter((entry) => entry === "operator notice failed")
    ).toHaveLength(3);

    harness.makeRetriesDue(["operator_notice"]);
    const second = await harness.run((service) =>
      service.settleDue({ limit: 10 })
    );
    expect(second).toEqual({ claimed: 1, settled: 0, failed: 1 });
    const backedOff = onlyRow(harness).stepRetries.operator_notice;
    expect(backedOff).toMatchObject({
      attempts: 2,
      failureCode: "operator_notice_failed",
    });
    expect(minutesUntil(backedOff.retryAt)).toBe(10);
    expect(onlyRow(harness).stepRetries.receipt.attempts).toBe(1);

    harness.makeRetriesDue(["operator_notice"]);
    const last = await harness.run((service) =>
      service.settleDue({ limit: 10 })
    );
    expect(last).toEqual({ claimed: 1, settled: 1, failed: 0 });
    expect(harness.emailNames).toEqual(["Alex Example", "Alex Example"]);
    expect(
      harness.log.filter((entry) => entry.startsWith("receipt to"))
    ).toHaveLength(1);
    expect(
      harness.log.filter((entry) => entry.startsWith("cancel"))
    ).toHaveLength(1);
  });

  test("cancels the booking when the receipt address can't be read on a retry", async () => {
    const harness = makeHarness({
      receiptFailures: 3,
      cancellationFailures: [
        cancellationFailure(false, "reservation_invalid_state"),
      ],
    });
    await harness.submitQuoted();
    harness.setAccountReadable(false);
    harness.makeRetriesDue(["receipt", "contract_cancellation"]);

    await harness.run((service) => service.settleDue({ limit: 10 }));

    const row = onlyRow(harness);
    expect(row.contractCancelledAt).not.toBeNull();
    expect(row.stepRetries.receipt).toMatchObject({
      attempts: 2,
      failureCode: "customer_address_unavailable",
    });
    expect(row.settledAt).toBeNull();
  });
});

describe("WithdrawalService.withdraw statement name", () => {
  test("carries the profile name and ignores a typed one", async () => {
    const harness = makeHarness({});
    await harness.submitQuoted("Typed Name");

    expect(harness.emailNames).toEqual(["Alex Example", "Alex Example"]);
  });

  test("carries the trimmed typed name when the profile has none", async () => {
    const harness = makeHarness({ profileName: null });
    await harness.submitQuoted("  Sam Typed  ");

    expect(harness.emailNames).toEqual(["Sam Typed", "Sam Typed"]);
    expect(harness.rows.size).toBe(1);
  });

  test.each([
    ["no typed name", undefined],
    ["a blank typed name", "   "],
  ])(
    "requires a name and records nothing with %s when the profile has none",
    async (_case, customerName) => {
      const harness = makeHarness({ profileName: null });
      const confirmed = await harness.quotedInput();
      const exit = await harness.runExit((service) =>
        service.withdraw({
          ...confirmed,
          ...(customerName !== undefined && { customerName }),
        })
      );

      expect(exit).toMatchObject({
        _tag: "Failure",
        cause: {
          reasons: [{ error: { _tag: "WithdrawalNameRequiredError" } }],
        },
      });
      expect(harness.rows.size).toBe(0);
      expect(harness.log).toEqual([]);
    }
  );

  test("answers a recorded withdrawal's receipt without asking for a name", async () => {
    const harness = makeHarness({ profileName: null });
    const first = await harness.submitQuoted("Sam Typed");
    const second = await harness.run((service) => service.withdraw(input));

    expect(second.withdrawalId).toBe(first.withdrawalId);
  });
});

describe("WithdrawalService.settleDue", () => {
  test("finishes the cancellation a failed run left", async () => {
    const harness = makeHarness({
      cancellationFailures: [
        cancellationFailure(true),
        cancellationFailure(true),
        cancellationFailure(true),
      ],
    });
    await harness.submitQuoted();
    expect(onlyRow(harness)).toMatchObject({
      settledAt: null,
      stepRetries: { contract_cancellation: { attempts: 1 } },
    });

    harness.makeRetriesDue(["contract_cancellation"]);
    const summary = await harness.run((service) =>
      service.settleDue({ limit: 10 })
    );

    expect(summary).toEqual({ claimed: 1, settled: 1, failed: 0 });
    expect(
      harness.log.filter((entry) => entry.startsWith("receipt"))
    ).toHaveLength(1);
    expect(harness.log.at(-1)).toBe("cancel refund 66667");
  });
});

describe("WithdrawalService.settleRecorded", () => {
  const recordedRow = (claimedAt: Temporal.Instant | null) => {
    const submittedAt = Temporal.Instant.from("2027-01-10T08:00:00Z");
    return {
      submittedAt,
      row: contractWithdrawalFixture({
        contract,
        accountId,
        submittedAt,
        settlementClaimedAt: claimedAt,
      }),
    };
  };

  test("settles the recording's withdrawal under the claim it took", async () => {
    const harness = makeHarness({});
    const { row, submittedAt } = recordedRow(
      Temporal.Instant.from("2027-01-10T08:00:00Z")
    );
    harness.rows.set(row.id, row);
    await harness.run((service) =>
      service.settleRecorded({
        contract,
        receiptEmail,
        submittedAt,
      })
    );
    expect(onlyRow(harness).settledAt).not.toBeNull();
    expect(
      harness.log.filter((entry) => entry.startsWith("receipt"))
    ).toHaveLength(1);
  });

  test("leaves a withdrawal another run claimed to that run", async () => {
    const harness = makeHarness({});
    const { row, submittedAt } = recordedRow(
      Temporal.Instant.from("2027-01-10T08:20:00Z")
    );
    harness.rows.set(row.id, row);
    await harness.run((service) =>
      service.settleRecorded({
        contract,
        receiptEmail,
        submittedAt,
      })
    );
    expect(onlyRow(harness).settledAt).toBeNull();
    expect(harness.log).toEqual([]);
  });

  test("does nothing when no withdrawal was recorded", async () => {
    const harness = makeHarness({});
    await harness.run((service) =>
      service.settleRecorded({
        contract,
        receiptEmail,
        submittedAt: Temporal.Instant.from("2027-01-10T08:00:00Z"),
      })
    );
    expect(harness.log).toEqual([]);
  });
});

describe("WithdrawalService.quote", () => {
  test("quotes the refund, the statement details and the receipt address", async () => {
    const harness = makeHarness({});
    const quote = await harness.run((service) => service.quote(input));

    expect(quote).toEqual({
      refundTermsKey: expect.stringMatching(/^[a-f0-9]{64}$/),
      contractId: "reservation-1",
      contractLabel: "Office · 10.–12. 1. 2027",
      customerName: "Alex Example",
      receiptEmail,
      paidAmount: paid,
      refundAmount: { ...paid, value: 66_667 },
      refundBasis: { kind: "partial", unit: "day", unstarted: 2, total: 3 },
      periodEndsAt: withdrawable.withdrawable
        ? withdrawable.periodEndsAt
        : Temporal.Now.instant(),
    });
    expect(harness.rows.size).toBe(0);
  });

  test("refuses a quote once the customer withdrew", async () => {
    const harness = makeHarness({});
    await harness.submitQuoted();
    const exit = await harness.runExit((service) => service.quote(input));

    expect(exit).toMatchObject({
      _tag: "Failure",
      cause: { reasons: [{ error: { reason: "already_withdrawn" } }] },
    });
  });
});

describe("WithdrawalService.settleNow", () => {
  test("retries a failing step before its scheduled retry and settles the withdrawal", async () => {
    const harness = makeHarness({
      cancellationFailures: [cancellationFailure(false)],
    });
    await harness.submitQuoted();
    expect(onlyRow(harness).stepRetries.contract_cancellation).toMatchObject({
      attempts: 1,
      failureCode: "reservation_dotypos_failed",
    });
    expect(
      minutesUntil(onlyRow(harness).stepRetries.contract_cancellation.retryAt)
    ).toBe(5);

    const outcome = await harness.run((service) => service.settleNow(contract));

    expect(outcome).toEqual(
      Option.some({ outcome: "settled", withdrawal: onlyRow(harness) })
    );
    expect(harness.log.at(-1)).toBe("cancel refund 66667");
    expect(
      harness.log.filter((entry) => entry.startsWith("receipt to"))
    ).toHaveLength(1);
    expect(getWithdrawalSettlementStatus(onlyRow(harness))).toEqual({
      settlement: "settled",
      failingSteps: [],
    });
  });

  test("records another failure with its attempt when the step still fails", async () => {
    const harness = makeHarness({
      cancellationFailures: [
        cancellationFailure(false),
        cancellationFailure(false, "reservation_dotypos_unavailable"),
      ],
    });
    await harness.submitQuoted();

    const outcome = await harness.run((service) => service.settleNow(contract));

    const row = onlyRow(harness);
    expect(outcome).toEqual(
      Option.some({ outcome: "failed", withdrawal: row })
    );
    expect(row.settledAt).toBeNull();
    expect(row.settlementClaimedAt).toBeNull();
    expect(row.stepRetries.contract_cancellation).toMatchObject({
      attempts: 2,
      failureCode: "reservation_dotypos_unavailable",
    });
  });

  test("settles only the contract's own withdrawal", async () => {
    const harness = makeHarness({
      cancellationFailures: [cancellationFailure(false)],
    });
    await harness.submitQuoted();
    const own = onlyRow(harness);
    const otherId = withdrawalIdSchema.make("withdrawal-other");
    const other: ContractWithdrawal = {
      ...own,
      id: otherId,
      contract: { kind: "reservation", id: "reservation-2" },
      settlementClaimedAt: null,
    };
    harness.rows.set(otherId, other);
    const cancellations = harness.log.filter((entry) =>
      entry.startsWith("cancel")
    ).length;

    await harness.run((service) => service.settleNow(contract));

    expect(harness.rows.get(own.id)?.settledAt).not.toBeNull();
    expect(harness.rows.get(otherId)).toEqual(other);
    expect(
      harness.log.filter((entry) => entry.startsWith("cancel"))
    ).toHaveLength(cancellations + 1);
  });

  test("does nothing again for a settled withdrawal", async () => {
    const harness = makeHarness({});
    await harness.submitQuoted();
    const settled = onlyRow(harness);
    const steps = harness.log.length;

    const outcome = await harness.run((service) => service.settleNow(contract));

    expect(outcome).toEqual(
      Option.some({ outcome: "already_settled", withdrawal: settled })
    );
    expect(harness.log).toHaveLength(steps);
    expect(onlyRow(harness)).toEqual(settled);
  });

  test("leaves a withdrawal another run is settling", async () => {
    const harness = makeHarness({
      cancellationFailures: [cancellationFailure(false)],
    });
    await harness.submitQuoted();
    const busy: ContractWithdrawal = {
      ...onlyRow(harness),
      settlementClaimedAt: Temporal.Now.instant(),
    };
    harness.rows.set(busy.id, busy);
    const steps = harness.log.length;

    const outcome = await harness.run((service) => service.settleNow(contract));

    expect(outcome).toEqual(
      Option.some({ outcome: "in_progress", withdrawal: busy })
    );
    expect(harness.log).toHaveLength(steps);
    expect(onlyRow(harness)).toEqual(busy);
  });

  test("answers none for a contract without a withdrawal", async () => {
    const harness = makeHarness({});

    const outcome = await harness.run((service) => service.settleNow(contract));

    expect(outcome).toEqual(Option.none());
    expect(harness.log).toEqual([]);
  });
});

describe("WithdrawalService.settleQueued", () => {
  const claimedAt = Temporal.Instant.from("2027-01-10T08:00:00Z");

  /** A withdrawal whose emails are sent, and whose cancellation is queued. */
  const queuedCancellation = async (
    beforeCancellation?: () => Effect.Effect<void>
  ) => {
    const harness = makeHarness({
      cancellationFailures: [cancellationFailure(false)],
      beforeCancellation,
    });
    await harness.submitQuoted();
    harness.makeRetriesDue(["contract_cancellation"]);
    const row = onlyRow(harness);
    harness.rows.set(row.id, { ...row, settlementClaimedAt: claimedAt });
    harness.log.length = 0;
    return { harness, claim: { id: row.id, claimedAt } };
  };

  test("a run that reaches its limit stops, and leaves only its open step to the schedule", async () => {
    let stuck = true;
    let undone = false;
    const { harness, claim } = await queuedCancellation(() =>
      stuck
        ? Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.andThen(
                Effect.sleep("7 seconds"),
                Effect.sync(() => {
                  undone = true;
                })
              )
            )
          )
        : Effect.void
    );
    const claimHeld: boolean[] = [];
    await harness.run((service) =>
      Effect.gen(function* () {
        const run = yield* Effect.forkChild(service.settleQueued(claim));
        // A worker runs one job at a time, and this one may take 300 seconds.
        for (const time of ["119 seconds", "3 seconds", "8 seconds"] as const) {
          yield* TestClock.adjust(time);
          claimHeld.push(onlyRow(harness).settlementClaimedAt !== null);
        }
        yield* Fiber.join(run);
      }).pipe(Effect.provide(TestClock.layer()))
    );
    // The claim is free only once the stopped step has undone its work.
    expect(claimHeld).toEqual([true, true, false]);
    expect(undone).toBe(true);
    expect(harness.log).toEqual(["deferred"]);

    stuck = false;
    await harness.run((service) => service.settleDue({ limit: 5 }));
    expect(harness.log).toEqual(["deferred", "cancel refund 66667"]);
    expect(onlyRow(harness).settledAt).not.toBeNull();
  });

  test("only the claim its message names is settled, once", async () => {
    const { harness, claim } = await queuedCancellation();
    await harness.run((service) =>
      service.settleQueued({ ...claim, claimedAt: claimedAt.add({ hours: 1 }) })
    );
    expect(harness.log).toEqual([]);

    await harness.run((service) => service.settleQueued(claim));
    await harness.run((service) => service.settleQueued(claim));
    expect(harness.log).toEqual(["cancel refund 66667"]);
  });
});
