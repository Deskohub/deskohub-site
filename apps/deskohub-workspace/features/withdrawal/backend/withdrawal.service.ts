import { createHash } from "node:crypto";
import { UnlimitedPassWithdrawals } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-withdrawals";
import {
  Context,
  Data,
  Duration,
  Effect,
  Layer,
  Option,
  Schedule,
} from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  type CustomerAccountAccessError,
  CustomerAccountContactService,
  CustomerAccountSections,
  HeldCustomerAccount,
} from "@/features/account";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import type { CustomerAccountId } from "@/features/account/customer-account";
import { AccountingStorage } from "@/features/accounting/backend/accounting-storage";
import type { Locale } from "@/features/i18n";
import { EntryPackWithdrawals } from "@/features/passes/backend/entry-pack-withdrawals";
import { decodePassWithdrawalOrderId } from "@/features/passes/backend/pass-withdrawal-payment";
import { ReservationCancellation } from "@/features/reservation/backend/reservation-cancellation.service";
import { ReservationWithdrawals } from "@/features/reservation/backend/reservation-withdrawals";
import { WorkspaceReservationService } from "@/features/reservation/backend/workspace-reservation.service";
import type { Money } from "@/shared/money/money";
import type {
  ContractCancellationError,
  WithdrawableContract,
  WithdrawableContractFamily,
  WithdrawableContractRef,
} from "../withdrawable-contract";
import type { WithdrawalAssessment } from "../withdrawal-assessment";
import type {
  WithdrawalQuote,
  WithdrawalReceipt,
  WithdrawalRefusal,
} from "../withdrawal-read-model";
import { WithdrawableContractFamilies } from "./withdrawable-contract-families";
import {
  type ContractWithdrawal,
  WithdrawalRepository,
  type WithdrawalSettlementStep,
  withdrawalSettlementSteps,
  withdrawalStepDoneAt,
} from "./withdrawal.repository";
import {
  withdrawalContractReaderFamilies,
  withdrawalContractReaders,
} from "./withdrawal-contract-readers";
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

export {
  WithdrawalNameRequiredError,
  WithdrawalRefundChangedError,
  WithdrawalRefusedError,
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
   * Settles a withdrawal the backend just recorded for this request, under
   * the claim its recording took: the same run `withdraw` starts locally.
   */
  readonly settleRecorded: (input: {
    readonly contract: WithdrawableContractRef;
    readonly receiptEmail: string;
    /** The recording's submission instant, which its claim was taken at. */
    readonly submittedAt: Temporal.Instant;
  }) => Effect.Effect<void, WithdrawalUnavailableError>;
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
        });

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
            const recorded = yield* repository
              .findByContract(contract)
              .pipe(Effect.mapError(ledgerUnavailable));
            if (Option.isNone(recorded)) {
              return yield* Effect.logWarning(
                "Recorded withdrawal was not found to settle"
              );
            }
            const { settlementClaimedAt } = recorded.value;
            // Only the recording's own claim; a later run's claim is its own.
            if (
              !settlementClaimedAt ||
              Temporal.Instant.compare(settlementClaimedAt, submittedAt) !== 0
            ) {
              return;
            }
            yield* settle(recorded.value, receiptEmail);
          }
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

  /** The service over the authentication the channel provides. */
  static ForProvidedAuthentication = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WithdrawalEmails.Live,
        WithdrawableContractFamilies.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              ReservationWithdrawals.Live,
              EntryPackWithdrawals.Default.pipe(
                Layer.provide(ReservationCancellation.Live),
                Layer.provide(WorkspaceReservationService.Live),
                Layer.provide(AccountingStorage.Live)
              ),
              UnlimitedPassWithdrawals.Default.pipe(
                Layer.provide(AccountingStorage.Live)
              )
            ).pipe(Layer.provide(withdrawalContractReaderFamilies))
          )
        ),
        WithdrawalRecording.Default.pipe(
          Layer.provide(withdrawalContractReaders),
          Layer.provide(CustomerAccountContactService.ForProvidedAuthentication)
        )
      ).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            WithdrawalRepository.Default,
            CustomerAccountSections.ForProvidedAuthentication
          )
        )
      )
    ),
    Layer.provide(WorkspaceDatabase.Default)
  );

  /** The service reading the browser session. */
  static Live = this.ForProvidedAuthentication.pipe(
    Layer.provide(CustomerAuthentication.Default)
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
