import type { DotyposReservationId } from "@deskohub/dotypos";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type {
  WithdrawalAssessment,
  WithdrawalRefundBasis,
} from "@deskohub/workspace-domain/features/withdrawal/withdrawal-assessment";
import type {
  WithdrawableContractKind,
  WithdrawalId,
} from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { Data, type Effect, type Option } from "effect";

/** Names one contract across product families. */
export type WithdrawableContractRef = {
  readonly kind: WithdrawableContractKind;
  /** The contract's id within its family, such as a reservation id. */
  readonly id: string;
};

export type WithdrawalBookingInterval = {
  readonly reservationId: WorkspaceReservationId;
  readonly dotyposReservationId: DotyposReservationId;
  readonly interval: {
    readonly startsAt: Temporal.Instant;
    readonly endsAt: Temporal.Instant;
  };
};

/** A customer's contract as its family reads it for a withdrawal. */
export type WithdrawableContract = {
  readonly ref: WithdrawableContractRef;
  /** Identifies the contract in the statement and the receipt, in the locale read. */
  readonly label: string;
  readonly paidAmount: Money;
  /** Booking intervals resolved before recording, keyed by the provider booking. */
  readonly bookingIntervals?: readonly WithdrawalBookingInterval[];
  /** The contract's withdrawal standing at `now`. */
  readonly assess: (now: Temporal.Instant) => WithdrawalAssessment;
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
 * The port each product family that sells withdrawable contracts implements.
 * The withdrawal service owns everything shared: the record, the receipt and
 * operator emails, retries and the read model. A family only reads its
 * contracts, assesses them, and ends one after a recorded withdrawal.
 */
export interface WithdrawableContractFamily {
  readonly kind: WithdrawableContractKind;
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
 * The read side of a family: what the backend needs to quote and record a
 * withdrawal. Cancelling the withdrawn contract stays with the family.
 */
export type WithdrawableContractReader = Pick<
  WithdrawableContractFamily,
  "kind" | "find"
>;
