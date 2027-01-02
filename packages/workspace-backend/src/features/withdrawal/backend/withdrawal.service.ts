import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type {
  WithdrawalQuote,
  WithdrawalReceipt,
} from "@deskohub/workspace-domain/features/withdrawal/withdrawal-read-model";
import {
  Context,
  Data,
  Duration,
  Effect,
  Layer,
  Option,
  Schedule,
} from "effect";
import {
  CustomerAccountSections,
  HeldCustomerAccount,
} from "../../account/backend/customer-account-sections";
import type {
  ContractCancellationError,
  WithdrawableContractRef,
} from "../withdrawable-contract";
import { WithdrawableContractFamilies } from "./withdrawable-contract-families";
import {
  type ContractWithdrawal,
  type SettlementClaim,
  WithdrawalRepository,
  type WithdrawalSettlementStep,
  withdrawalSettlementSteps,
  withdrawalStepDoneAt,
} from "./withdrawal.repository";
import { WithdrawalEmails } from "./withdrawal-emails.service";
import {
  type WithdrawalFailure,
  type WithdrawalInput,
  type WithdrawalNameRequiredError,
  WithdrawalRecording,
  type WithdrawalRefundChangedError,
  type WithdrawalSubmission,
  WithdrawalUnavailableError,
} from "./withdrawal-recording";

/**
 * What a manual settlement did. `in_progress` means the attempt couldn't
 * acquire or keep the claim. The competing run may have ended by the time
 * this attempt reads the withdrawal again.
 */
type WithdrawalSettleNowOutcome =
  | "settled"
  | "failed"
  | "already_settled"
  | "in_progress";

/** What one settlement pass did. */
type WithdrawalSettlementSummary = {
  readonly claimed: number;
  readonly settled: number;
  readonly failed: number;
};

interface IWithdrawalService {
  /** The signed-in author's withdrawal quote for a contract they may withdraw from now. */
  readonly quote: (
    input: WithdrawalInput
  ) => Effect.Effect<WithdrawalQuote, WithdrawalFailure>;
  /**
   * Records the signed-in author's withdrawal if the refund terms match the
   * confirmed quote, then sends the receipt, the operator notice and ends the
   * contract. A later step that fails is retried by `settleDue`. Submitting
   * again answers the recorded withdrawal's receipt. The statement carries
   * the profile name, else the trimmed typed one; with neither, a new
   * withdrawal fails with `WithdrawalNameRequiredError`.
   */
  readonly withdraw: (
    input: WithdrawalSubmission
  ) => Effect.Effect<
    WithdrawalReceipt,
    | WithdrawalFailure
    | WithdrawalNameRequiredError
    | WithdrawalRefundChangedError
  >;
  /**
   * Settles a withdrawal just recorded for this request: the same run
   * `withdraw` starts locally. It first takes over the recording's claim, so
   * when the backend and the website both call this, one of them settles.
   */
  readonly settleRecorded: (input: {
    readonly contract: WithdrawableContractRef;
    readonly receiptEmail: string;
    /** The recording's submission instant, which its claim was taken at. */
    readonly submittedAt: Temporal.Instant;
  }) => Effect.Effect<void, WithdrawalUnavailableError>;
  /**
   * Settles the withdrawal a queued message names, if its claim is still the
   * one the message carries. The queue runs one message at a time and paid
   * orders wait behind this one, so the run stops at `queuedSettlementLimit`
   * and leaves its unfinished steps to `settleDue`. It fails only before it
   * starts, when the message can be delivered again.
   */
  readonly settleQueued: (
    claim: SettlementClaim
  ) => Effect.Effect<void, WithdrawalUnavailableError>;
  /**
   * Settles the contract's withdrawal now, as `settleDue` would with every
   * waiting step due, for an administrator who fixed a failure's cause.
   * Answers none when the contract has no withdrawal.
   */
  readonly settleNow: (contract: WithdrawableContractRef) => Effect.Effect<
    Option.Option<{
      readonly outcome: WithdrawalSettleNowOutcome;
      readonly withdrawal: ContractWithdrawal;
    }>,
    WithdrawalUnavailableError
  >;
  /** Retries the unfinished steps of up to `limit` due withdrawals. */
  readonly settleDue: (input: {
    readonly limit: number;
  }) => Effect.Effect<WithdrawalSettlementSummary, WithdrawalUnavailableError>;
}

/** Customers' withdrawals from contracts of every family. */
export class WithdrawalService extends Context.Service<
  WithdrawalService,
  IWithdrawalService
>()("@deskohub-workspace/withdrawal/WithdrawalService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const repository = yield* WithdrawalRepository;
      const emails = yield* WithdrawalEmails;
      const families = yield* WithdrawableContractFamilies;
      const sections = yield* CustomerAccountSections;
      const recording = yield* WithdrawalRecording;

      const ledgerUnavailable = (cause: unknown) =>
        new WithdrawalUnavailableError({
          message: "The withdrawal ledger could not be read or written.",
          cause,
        });

      /** The account's login email, read under a hold without a session. */
      const accountEmail = (accountId: CustomerAccountId) =>
        sections.withActiveAccount(
          accountId,
          Effect.gen(function* () {
            return (yield* HeldCustomerAccount).email;
          }),
          { recheck: "active" }
        );

      /**
       * Runs the withdrawal's unfinished steps that are due, under the claim
       * it holds, in order: receipt, operator notice, cancellation. Each step
       * retries on its own schedule, so a failing email never holds the
       * cancellation back. The run settles the withdrawal once every step is
       * done, else schedules the next run for the earliest step retry; the
       * claim's loss ends it quietly.
       */
      const settle = Effect.fnUntraced(function* (
        withdrawal: ContractWithdrawal,
        receiptEmail?: string
      ) {
        const claimedAt = withdrawal.settlementClaimedAt;
        if (!claimedAt) return "skipped" as const;
        const claim = { id: withdrawal.id, claimedAt };
        const family = families.get(withdrawal.contract.kind);
        const startedAt = Temporal.Now.instant();
        const done = new Set(
          withdrawalSettlementSteps.filter((step) =>
            withdrawalStepDoneAt(withdrawal, step)
          )
        );
        const retriesScheduled = new Map<
          WithdrawalSettlementStep,
          Temporal.Instant
        >();
        const isDue = (step: WithdrawalSettlementStep) => {
          if (done.has(step)) return false;
          const { retryAt } = withdrawal.stepRetries[step];
          return !retryAt || Temporal.Instant.compare(retryAt, startedAt) <= 0;
        };
        let isHeldUp = false;
        const keepClaim = (held: boolean) =>
          held ? Effect.void : Effect.fail(new SettlementClaimLostError());

        const recordFailure = Effect.fnUntraced(function* (
          failure: SettlementStepError
        ) {
          const { attempts } = withdrawal.stepRetries[failure.step];
          const retryAt = Temporal.Now.instant().add({
            milliseconds: Duration.toMillis(settlementRetryDelay(attempts)),
          });
          // Only fixed codes: a provider failure may carry the address.
          yield* Effect.logWarning("Withdrawal settlement step failed").pipe(
            Effect.annotateLogs({
              step: failure.step,
              failureCode: failure.code,
              failureTag: failure.causeTag,
              stepAttempts: attempts + 1,
            })
          );
          retriesScheduled.set(failure.step, retryAt);
          yield* keepClaim(
            yield* repository.recordStepFailure({
              ...claim,
              step: failure.step,
              failureCode: failure.code,
              retryAt,
            })
          );
          // Each step counts its own failures; only the first to get there tells.
          isHeldUp ||=
            attempts + 1 === heldUpAfterAttempts &&
            Object.values(withdrawal.stepRetries).every(
              (step) => step.attempts < heldUpAfterAttempts
            );
        });

        /**
         * One email to staff for a pass withdrawal that keeps failing. It is
         * extra to the alert in administration, so its own failure changes
         * nothing about the settlement.
         */
        const tellStaffHeldUp = Effect.suspend(() =>
          isHeldUp && withdrawal.contract.kind !== "reservation"
            ? Effect.option(accountEmail(withdrawal.accountId)).pipe(
                Effect.flatMap((customerEmail) =>
                  emails.sendHeldUpNotice({ withdrawal, customerEmail })
                ),
                Effect.retry({
                  schedule: Schedule.exponential("250 millis"),
                  times: 2,
                }),
                Effect.catch((error) =>
                  Effect.logError(
                    "Staff could not be emailed about a held-up withdrawal"
                  ).pipe(Effect.annotateLogs({ failureTag: error._tag }))
                )
              )
            : Effect.void
        );

        const runStep = <E extends { readonly _tag: string }>(
          step: WithdrawalSettlementStep,
          work: Effect.Effect<void, E>,
          isTransient: (error: E) => boolean,
          failureCode: (error: E) => string
        ) =>
          isDue(step)
            ? work.pipe(
                Effect.retry({
                  schedule: Schedule.exponential("250 millis"),
                  times: 2,
                  while: isTransient,
                }),
                Effect.mapError(
                  (cause) =>
                    new SettlementStepError({
                      step,
                      code: failureCode(cause),
                      causeTag: cause._tag,
                      cause,
                    })
                ),
                Effect.andThen(
                  repository.markStepDone({
                    ...claim,
                    step,
                    doneAt: Temporal.Now.instant(),
                  })
                ),
                Effect.flatMap(keepClaim),
                Effect.andThen(
                  Effect.sync(() => {
                    done.add(step);
                  })
                ),
                Effect.catchTag("SettlementStepError", recordFailure)
              )
            : Effect.void;

        /**
         * The address the due emails go to; an unreadable one fails each due
         * email step, and the cancellation still runs.
         */
        const readCustomerEmail = (
          dueEmailSteps: readonly WithdrawalSettlementStep[]
        ) => {
          if (dueEmailSteps.length === 0) {
            return Effect.succeed(Option.none<string>());
          }
          if (receiptEmail) return Effect.succeed(Option.some(receiptEmail));
          return accountEmail(withdrawal.accountId).pipe(
            Effect.map(Option.some),
            Effect.catch((cause) =>
              Effect.as(
                Effect.forEach(dueEmailSteps, (step) =>
                  recordFailure(
                    new SettlementStepError({
                      step,
                      code: "customer_address_unavailable",
                      causeTag: cause._tag,
                      cause,
                    })
                  )
                ),
                Option.none<string>()
              )
            )
          );
        };

        const settlement = Effect.gen(function* () {
          const dueEmailSteps = (
            ["receipt", "operator_notice"] as const
          ).filter(isDue);
          const customerEmail = yield* readCustomerEmail(dueEmailSteps);
          if (Option.isSome(customerEmail)) {
            // The receipt goes first: the law asks for it without delay.
            yield* runStep(
              "receipt",
              emails.sendReceipt({
                withdrawal,
                receiptEmail: customerEmail.value,
              }),
              () => true,
              () => "receipt_send_failed"
            );
            yield* runStep(
              "operator_notice",
              emails.sendOperatorNotice({
                withdrawal,
                customerEmail: customerEmail.value,
              }),
              () => true,
              () => "operator_notice_failed"
            );
          }
          yield* runStep(
            "contract_cancellation",
            family.cancel({
              contractId: withdrawal.contract.id,
              withdrawalId: withdrawal.id,
              accountId: withdrawal.accountId,
              submittedAt: withdrawal.submittedAt,
              refundAmount: withdrawal.refundAmount,
              refundBasis: withdrawal.refundBasis,
            }),
            (error: ContractCancellationError) => error.transient,
            (error: ContractCancellationError) => error.code
          );
          const unfinished = withdrawalSettlementSteps.filter(
            (step) => !done.has(step)
          );
          if (unfinished.length === 0) {
            yield* repository.markSettled({
              ...claim,
              settledAt: Temporal.Now.instant(),
            });
            return "settled" as const;
          }
          yield* repository.deferSettlement({
            ...claim,
            nextSettlementAt: unfinished
              .map(
                (step) =>
                  retriesScheduled.get(step) ??
                  withdrawal.stepRetries[step].retryAt ??
                  startedAt
              )
              .reduce((earliest, retryAt) =>
                Temporal.Instant.compare(retryAt, earliest) < 0
                  ? retryAt
                  : earliest
              ),
          });
          return retriesScheduled.size > 0
            ? ("failed" as const)
            : ("deferred" as const);
        });

        return yield* settlement.pipe(
          Effect.tap(tellStaffHeldUp),
          Effect.catchTag("SettlementClaimLostError", () =>
            Effect.as(
              Effect.logInfo(
                "Withdrawal settlement stopped: another run took the claim"
              ),
              "skipped" as const
            )
          ),
          Effect.catch(
            Effect.fn(function* (error) {
              // The ledger itself failed; try again after the first delay.
              yield* Effect.logError(
                "Withdrawal settlement could not record its progress"
              ).pipe(Effect.annotateLogs({ failureTag: error._tag }));
              yield* repository
                .deferSettlement({
                  ...claim,
                  nextSettlementAt: Temporal.Now.instant().add({
                    milliseconds: Duration.toMillis(settlementRetryDelay(0)),
                  }),
                })
                .pipe(
                  Effect.catch((deferError) =>
                    Effect.logError(
                      "Withdrawal settlement could not schedule its next run"
                    ).pipe(Effect.annotateLogs({ failureTag: deferError._tag }))
                  )
                );
              return "failed" as const;
            })
          ),
          Effect.annotateLogs({
            withdrawalId: withdrawal.id,
            contractKind: withdrawal.contract.kind,
            contractId: withdrawal.contract.id,
          })
        );
      });

      return {
        quote: recording.quote,
        withdraw: Effect.fn("WithdrawalService.withdraw")(
          function* (input) {
            const { withdrawal, recorded, receiptEmail } =
              yield* recording.record(input);
            if (recorded) {
              yield* Effect.logInfo("Withdrawal recorded");
              yield* settle(withdrawal, receiptEmail);
            }
            return {
              withdrawalId: withdrawal.id,
              submittedAt: withdrawal.submittedAt,
              refundAmount: withdrawal.refundAmount,
              receiptEmail,
            } satisfies WithdrawalReceipt;
          },
          (effect, input) => effect.pipe(annotateWithdrawalInput(input))
        ),
        settleRecorded: Effect.fn("WithdrawalService.settleRecorded")(
          function* ({ contract, receiptEmail, submittedAt }) {
            const claimed = yield* repository
              .takeRecordingClaim({ contract, submittedAt })
              .pipe(Effect.mapError(ledgerUnavailable));
            if (Option.isNone(claimed)) {
              return yield* Effect.logInfo(
                "Recorded withdrawal is settled by another run"
              );
            }
            yield* settle(claimed.value, receiptEmail);
          }
        ),
        settleQueued: Effect.fn("WithdrawalService.settleQueued")(
          function* (claim) {
            const claimed = yield* repository
              .takeOverClaim(claim)
              .pipe(Effect.mapError(ledgerUnavailable));
            if (Option.isNone(claimed)) {
              return yield* Effect.logInfo(
                "Queued withdrawal is settled by another run"
              );
            }
            const withdrawal = claimed.value;
            const ended = yield* settle(withdrawal).pipe(
              // Waits for what the stopped step undoes, such as a transaction.
              Effect.timeoutOption(queuedSettlementLimit)
            );
            if (Option.isSome(ended) || !withdrawal.settlementClaimedAt) return;
            yield* Effect.logWarning(
              "Queued withdrawal settlement ran out of time"
            );
            // Without this the claim would block the schedule until it lapses.
            yield* repository
              .deferSettlement({
                id: withdrawal.id,
                claimedAt: withdrawal.settlementClaimedAt,
                nextSettlementAt: Temporal.Now.instant(),
              })
              .pipe(
                Effect.catch((error) =>
                  Effect.logError(
                    "Withdrawal settlement could not schedule its next run"
                  ).pipe(Effect.annotateLogs({ failureTag: error._tag }))
                )
              );
          },
          (effect, { id }) =>
            effect.pipe(Effect.annotateLogs({ withdrawalId: id }))
        ),
        settleNow: Effect.fn("WithdrawalService.settleNow")(
          function* (contract) {
            const now = Temporal.Now.instant();
            const found = yield* repository
              .claimNow({
                contract,
                now,
                staleClaimBefore: now.subtract({
                  milliseconds: Duration.toMillis(settlementClaimLifetime),
                }),
              })
              .pipe(Effect.mapError(ledgerUnavailable));
            if (Option.isNone(found)) return Option.none();
            const { withdrawal, claimed } = found.value;
            const unclaimedOutcome = withdrawal.settledAt
              ? "already_settled"
              : "skipped";
            const outcome = claimed
              ? yield* settle(withdrawal)
              : unclaimedOutcome;
            const current = yield* repository
              .findByContract(contract)
              .pipe(Effect.mapError(ledgerUnavailable));
            const manualOutcome = {
              already_settled: "already_settled",
              settled: "settled",
              failed: "failed",
              // Waiting steps are due under the manual claim.
              deferred: "failed",
              skipped: "in_progress",
            } as const;
            return Option.map(current, (latest) => ({
              outcome: manualOutcome[outcome],
              withdrawal: latest,
            }));
          },
          (effect, contract) =>
            effect.pipe(
              Effect.annotateLogs({
                contractKind: contract.kind,
                contractId: contract.id,
              })
            )
        ),
        settleDue: Effect.fn("WithdrawalService.settleDue")(function* (input) {
          const now = Temporal.Now.instant();
          const claimed = yield* repository
            .claimDue({
              now,
              staleClaimBefore: now.subtract({
                milliseconds: Duration.toMillis(settlementClaimLifetime),
              }),
              limit: input.limit,
            })
            .pipe(Effect.mapError(ledgerUnavailable));
          const outcomes = yield* Effect.forEach(claimed, (withdrawal) =>
            settle(withdrawal)
          );
          return {
            claimed: claimed.length,
            settled: outcomes.filter((outcome) => outcome === "settled").length,
            failed: outcomes.filter((outcome) => outcome === "failed").length,
          };
        }),
      } satisfies IWithdrawalService;
    })
  );
}

/** A settlement step failed after its immediate retries. */
class SettlementStepError extends Data.TaggedError("SettlementStepError")<{
  readonly step: WithdrawalSettlementStep;
  readonly code: string;
  /** The wrapped failure's tag, the only part of it logs carry. */
  readonly causeTag: string;
  readonly cause: unknown;
}> {}

/** Another settlement run took over this withdrawal's claim. */
class SettlementClaimLostError extends Data.TaggedError(
  "SettlementClaimLostError"
) {}

/** How long a settlement run owns its claim before another may take over. */
const settlementClaimLifetime = Duration.minutes(10);

/**
 * How long one queued run may take. The provider timeouts alone set no useful
 * bound: an Entry pack cancels each of its bookings with several Dotypos
 * calls, and one call may retry for two minutes. The task may run for 300
 * seconds, which leaves time to stop the run and give its claim back.
 */
const queuedSettlementLimit = Duration.minutes(2);

/**
 * The failed attempt of a step after which staff are emailed about a pass
 * withdrawal: about 105 minutes after submission when only the job retries.
 */
const heldUpAfterAttempts = 5;

/**
 * The wait before a settlement step's next attempt after `attempts` failed
 * ones: five minutes, doubling up to six hours, so a lasting failure keeps
 * being retried while administrators see it waiting.
 */
const settlementRetryDelay = (attempts: number) =>
  Duration.min(
    Duration.minutes(5 * 2 ** Math.min(attempts, 10)),
    Duration.hours(6)
  );

const annotateWithdrawalInput =
  (input: WithdrawalInput) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.annotateLogs({
        contractKind: input.contract.kind,
        contractId: input.contract.id,
      })
    );
