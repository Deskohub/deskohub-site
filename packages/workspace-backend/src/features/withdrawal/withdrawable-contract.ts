import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type {
  WithdrawalAssessment,
  WithdrawalRefundBasis,
} from "@deskohub/workspace-domain/features/withdrawal/withdrawal-assessment";
import type {
  WithdrawableContractKind,
  WithdrawalId,
} from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Data, type Effect, type Option } from "effect";
import type { SqlError } from "effect/sql";
import type { WorkspaceTransaction } from "../../db/database.service";
import type { CustomerAccountSectionOptions } from "../account/backend/customer-account-sections";

/** Names one contract across product families. */
export type WithdrawableContractRef = {
  readonly kind: WithdrawableContractKind;
  /** The contract's id within its family, such as a reservation id. */
  readonly id: string;
};

/** The contract changed between quoting and locking inside the recording transaction. */
export class WithdrawalContractChangedError extends Data.TaggedError(
  "WithdrawalContractChangedError"
) {}

/**
 * The withdrawal terms the customer confirmed, passed back to the product
 * inside the recording transaction so it can verify nothing changed under its
 * locks and commit its own withdrawal state.
 */
export type ContractWithdrawalCommitment = {
  readonly accountId: CustomerAccountId;
  readonly submittedAt: Temporal.Instant;
  readonly periodEndsAt: Temporal.Instant;
  readonly paidAmount: Money;
  readonly refundAmount: Money;
  readonly refundBasis: WithdrawalRefundBasis;
};

/**
 * Locks the contract inside the recording transaction before the ledger checks
 * for an existing withdrawal, and returns the effect that rechecks and commits
 * the product's own withdrawal state (answering the confirmed `periodEndsAt`)
 * when no withdrawal exists yet.
 */
export type ContractWithdrawalRecorder = (
  commitment: ContractWithdrawalCommitment
) => Effect.Effect<
  Effect.Effect<
    Temporal.Instant,
    | EffectDrizzleQueryError
    | SqlError.SqlError
    | WithdrawalContractChangedError,
    WorkspaceTransaction
  >,
  EffectDrizzleQueryError | SqlError.SqlError,
  WorkspaceTransaction
>;

/** A customer's contract as its family reads it for a withdrawal. */
export type WithdrawableContract = {
  readonly ref: WithdrawableContractRef;
  /** Identifies the contract in the statement and the receipt, in the locale read. */
  readonly label: string;
  readonly paidAmount: Money;
  /** The contract's withdrawal standing at `now`. */
  readonly assess: (now: Temporal.Instant) => WithdrawalAssessment;
  /** Locks and commits this contract's own withdrawal state with the ledger insert. */
  readonly prepareWithdrawal: ContractWithdrawalRecorder;
};

/** What a family's cancellation acts on after a withdrawal was recorded. */
export type ContractCancellation = {
  readonly contractId: string;
  readonly refundAmount: Money;
  readonly refundBasis: WithdrawalRefundBasis;
  /** Durable withdrawal facts passed by `WithdrawalService` when settling. */
  readonly withdrawalId?: WithdrawalId;
  readonly accountId?: CustomerAccountId;
  readonly submittedAt?: Temporal.Instant;
};

/** A family couldn't read its contracts. Nothing was decided. */
export class WithdrawableContractUnavailableError extends Data.TaggedError(
  "WithdrawableContractUnavailableError"
)<{
  readonly kind: WithdrawableContractKind;
  readonly message: string;
  readonly cause?: unknown;
}> {}

/**
 * A family couldn't end a withdrawn contract. `transient` failures may pass
 * on an immediate retry; every failure is retried later until it succeeds.
 */
export class ContractCancellationError extends Data.TaggedError(
  "ContractCancellationError"
)<{
  readonly kind: WithdrawableContractKind;
  /** A stable, low-cardinality code for logs and the administration. */
  readonly code: string;
  readonly transient: boolean;
  readonly message: string;
  readonly cause?: unknown;
}> {}

/**
 * The settlement port each product family that sells withdrawable contracts
 * implements. The withdrawal service owns everything shared: the record, the
 * receipt and operator emails, retries and the read model. A family only ends
 * a contract after its withdrawal was recorded.
 */
export interface WithdrawableContractFamily {
  readonly kind: WithdrawableContractKind;
  /**
   * Ends the contract after its withdrawal was recorded: stops the service
   * and marks what the payment owes back. Repeating it after it succeeded,
   * or after it failed part way, must be safe.
   */
  readonly cancel: (
    cancellation: ContractCancellation
  ) => Effect.Effect<void, ContractCancellationError>;
}

/**
 * The read and recording side of a family: what the backend needs to quote and
 * record a withdrawal. Cancelling the withdrawn contract stays with the family.
 */
export interface WithdrawableContractReader {
  readonly kind: WithdrawableContractKind;
  /**
   * Extra account-section lock options needed while recording a withdrawal of
   * `contractId`, when the product coordinates with other workflows on that
   * section.
   */
  readonly recordingSectionOptions?: (
    contractId: string
  ) => Omit<CustomerAccountSectionOptions, "recheck"> | undefined;
  /**
   * The account's contract, absent when it doesn't exist or the account may
   * not withdraw from it (it didn't conclude it).
   */
  readonly find: (input: {
    readonly contractId: string;
    readonly accountId: CustomerAccountId;
    readonly locale: Locale;
    readonly assessedAt?: Temporal.Instant;
  }) => Effect.Effect<
    Option.Option<WithdrawableContract>,
    WithdrawableContractUnavailableError
  >;
}
