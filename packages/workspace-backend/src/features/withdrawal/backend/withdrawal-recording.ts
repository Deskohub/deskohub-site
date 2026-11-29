import { createHash } from "node:crypto";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type {
  CustomerAccountAccessError,
  CustomerAccountId,
} from "@deskohub/workspace-domain/features/account/customer-account";
import type { WithdrawalAssessment } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-assessment";
import type {
  WithdrawalQuote,
  WithdrawalRefusal,
} from "@deskohub/workspace-domain/features/withdrawal/withdrawal-read-model";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { Context, Data, Effect, Layer, Option } from "effect";
import { CustomerAccountContactService } from "../../account/backend/customer-account-contact.service";
import {
  CustomerAccountSections,
  HeldCustomerAccount,
} from "../../account/backend/customer-account-sections";
import { decodePassWithdrawalOrderId } from "../../passes/backend/pass-withdrawal-payment";
import type {
  WithdrawableContract,
  WithdrawableContractReader,
  WithdrawableContractRef,
} from "../withdrawable-contract";
import { WithdrawableContractReaders } from "./withdrawable-contract-readers";
import { type ContractWithdrawal, WithdrawalRepository } from "./withdrawal.repository";

export class WithdrawalRefusedError extends Data.TaggedError(
  "WithdrawalRefusedError"
)<{
  readonly reason: WithdrawalRefusal;
}> {}

/**
 * The statement has no name to carry: the profile has none and the customer
 * didn't type one.
 */
export class WithdrawalNameRequiredError extends Data.TaggedError(
  "WithdrawalNameRequiredError"
) {}

export class WithdrawalRefundChangedError extends Data.TaggedError(
  "WithdrawalRefundChangedError"
)<{
  readonly quote: WithdrawalQuote;
}> {}

/** The withdrawal ledger or the contract's family couldn't be read. */
export class WithdrawalUnavailableError extends Data.TaggedError(
  "WithdrawalUnavailableError"
)<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export type WithdrawalInput = {
  readonly accountId: CustomerAccountId;
  readonly contract: WithdrawableContractRef;
  readonly locale: Locale;
};

/**
 * A withdrawal statement. `customerName` is the name the customer typed for
 * it, used only when the profile has none.
 */
export type WithdrawalSubmission = WithdrawalInput & {
  readonly customerName?: string;
  readonly refundTermsKey?: string;
};

export function makeWithdrawalQuote(
  contract: WithdrawableContract,
  assessment: Extract<WithdrawalAssessment, { withdrawable: true }>,
  customerName: string | null,
  receiptEmail: string
): WithdrawalQuote {
  const { refundAmount, refundBasis, periodEndsAt } = assessment;
  const moneyTerms = ({ value, currency, exponent }: Money) => [
    value,
    currency,
    exponent,
  ];
  const basisTerms =
    refundBasis.kind === "full"
      ? ["full"]
      : ["partial", refundBasis.unit, refundBasis.unstarted, refundBasis.total];
  const refundTermsKey = createHash("sha256")
    .update(
      JSON.stringify([
        contract.ref.kind,
        contract.ref.id,
        moneyTerms(contract.paidAmount),
        moneyTerms(refundAmount),
        basisTerms,
      ])
    )
    .digest("hex");
  return {
    contractId: contract.ref.id,
    contractLabel: contract.label,
    customerName,
    receiptEmail,
    paidAmount: contract.paidAmount,
    refundAmount,
    refundBasis,
    refundTermsKey,
    periodEndsAt,
  };
}

export type WithdrawalFailure =
  | WithdrawalRefusedError
  | WithdrawalUnavailableError
  | CustomerAccountAccessError;

/** A recorded withdrawal and whether this submission recorded it. */
export type WithdrawalRecordingResult = {
  readonly withdrawal: ContractWithdrawal;
  /** False when the contract already had this account's withdrawal. */
  readonly recorded: boolean;
  readonly receiptEmail: string;
};

interface IWithdrawalRecording {
  /** The signed-in author's withdrawal quote for a contract they may withdraw from now. */
  readonly quote: (
    input: WithdrawalInput
  ) => Effect.Effect<WithdrawalQuote, WithdrawalFailure>;
  /**
   * Records the author's withdrawal under the account hold if the refund
   * terms match the confirmed quote. Submitting again answers the recorded
   * withdrawal. The statement carries the profile name, else the trimmed
   * typed one; with neither, a new withdrawal fails with
   * `WithdrawalNameRequiredError`. Settling it is the caller's next step.
   */
  readonly record: (
    input: WithdrawalSubmission
  ) => Effect.Effect<
    WithdrawalRecordingResult,
    | WithdrawalFailure
    | WithdrawalNameRequiredError
    | WithdrawalRefundChangedError
  >;
}

/** Quotes and records customers' withdrawals from contracts of every family. */
export class WithdrawalRecording extends Context.Service<
  WithdrawalRecording,
  IWithdrawalRecording
>()("@deskohub/workspace-backend/withdrawal/WithdrawalRecording") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const repository = yield* WithdrawalRepository;
      const families = yield* WithdrawableContractReaders;
      const sections = yield* CustomerAccountSections;
      const contacts = yield* CustomerAccountContactService;

      const ledgerUnavailable = (cause: unknown) =>
        new WithdrawalUnavailableError({
          message: "The withdrawal ledger could not be read or written.",
          cause,
        });

      /** The customer's profile name, when one can be read; never fails. */
      const currentCustomerName = contacts.current.pipe(
        Effect.map((contact) => contact?.name ?? null),
        Effect.orElseSucceed(() => null)
      );

      /** Reads the contract and its standing under the account's hold. */
      const assessHeld = Effect.fnUntraced(function* (
        family: WithdrawableContractReader,
        input: WithdrawalInput,
        now: Temporal.Instant
      ) {
        const existing = yield* repository
          .findByContract(input.contract)
          .pipe(Effect.mapError(ledgerUnavailable));
        if (Option.isSome(existing)) {
          return yield* new WithdrawalRefusedError({
            reason:
              existing.value.accountId === input.accountId
                ? "already_withdrawn"
                : "not_found",
          });
        }
        const contract = yield* family
          .find({
            contractId: input.contract.id,
            accountId: input.accountId,
            locale: input.locale,
            assessedAt: now,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new WithdrawalUnavailableError({
                  message: "The contract could not be read.",
                  cause,
                })
            )
          );
        if (Option.isNone(contract)) {
          return yield* new WithdrawalRefusedError({ reason: "not_found" });
        }
        const assessment = contract.value.assess(now);
        if (!assessment.withdrawable) {
          return yield* new WithdrawalRefusedError({
            reason: assessment.reason,
          });
        }
        return { contract: contract.value, assessment };
      });

      return {
        quote: Effect.fn("WithdrawalRecording.quote")(
          function* (input) {
            const family = families.get(input.contract.kind);
            const customerName = yield* currentCustomerName;
            return yield* sections.withActiveAccount(
              input.accountId,
              Effect.gen(function* () {
                const held = yield* HeldCustomerAccount;
                const { contract, assessment } = yield* assessHeld(
                  family,
                  input,
                  Temporal.Now.instant()
                );
                return makeWithdrawalQuote(
                  contract,
                  assessment,
                  customerName,
                  held.email
                );
              })
            );
          },
          (effect, input) => effect.pipe(annotateWithdrawalInput(input))
        ),
        record: Effect.fn("WithdrawalRecording.record")(
          function* (input) {
            const family = families.get(input.contract.kind);
            const profileName = yield* currentCustomerName;
            const customerName =
              profileName ?? (input.customerName?.trim() || null);
            const passPurchaseOrderId =
              input.contract.kind === "entry-pack"
                ? Option.getOrUndefined(
                    decodePassWithdrawalOrderId(input.contract.id)
                  )
                : undefined;
            return yield* sections.withActiveAccount(
                input.accountId,
                Effect.gen(function* () {
                  const held = yield* HeldCustomerAccount;
                  const submittedAt = Temporal.Now.instant();
                  const assessed = yield* assessHeld(
                    family,
                    input,
                    submittedAt
                  ).pipe(
                    Effect.catchIf(
                      (error) =>
                        error._tag === "WithdrawalRefusedError" &&
                        error.reason === "already_withdrawn",
                      () => Effect.succeed(undefined)
                    )
                  );
                  if (!assessed) {
                    const existing = yield* repository
                      .findByContract(input.contract)
                      .pipe(
                        Effect.mapError(ledgerUnavailable),
                        Effect.flatMap(
                          Option.match({
                            onNone: () =>
                              Effect.fail(
                                new WithdrawalRefusedError({
                                  reason: "not_found",
                                })
                              ),
                            onSome: Effect.succeed,
                          })
                        )
                      );
                    return {
                      withdrawal: existing,
                      recorded: false,
                      receiptEmail: held.email,
                    };
                  }
                  if (input.refundTermsKey === undefined) {
                    return yield* new WithdrawalRefusedError({
                      reason: "not_withdrawable",
                    });
                  }
                  const { contract, assessment } = assessed;
                  const quote = makeWithdrawalQuote(
                    contract,
                    assessment,
                    profileName,
                    held.email
                  );
                  if (input.refundTermsKey !== quote.refundTermsKey) {
                    return yield* new WithdrawalRefundChangedError({ quote });
                  }
                  if (customerName === null) {
                    return yield* new WithdrawalNameRequiredError();
                  }
                  const result = yield* repository
                    .record({
                      contract: contract.ref,
                      accountId: input.accountId,
                      locale: input.locale,
                      contractLabel: contract.label,
                      statementName: customerName,
                      submittedAt,
                      periodEndsAt: assessment.periodEndsAt,
                      paidAmount: contract.paidAmount,
                      refundAmount: assessment.refundAmount,
                      refundBasis: assessment.refundBasis,
                      bookingIntervals: contract.bookingIntervals,
                    })
                    .pipe(
                      Effect.mapError((error) =>
                        error._tag === "WithdrawalContractChangedError"
                          ? new WithdrawalRefusedError({
                              reason: "not_withdrawable",
                            })
                          : ledgerUnavailable(error)
                      )
                    );
                  return { ...result, receiptEmail: held.email };
                }),
                passPurchaseOrderId ? { passPurchaseOrderId } : undefined
              );
          },
          (effect, input) => effect.pipe(annotateWithdrawalInput(input))
        ),
      } satisfies IWithdrawalRecording;
    })
  );
}

const annotateWithdrawalInput =
  (input: WithdrawalInput) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.annotateLogs({
        contractKind: input.contract.kind,
        contractId: input.contract.id,
      })
    );
