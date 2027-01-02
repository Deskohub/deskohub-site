import { isPassWithdrawalStatus } from "@deskohub/workspace-domain/features/passes/pass-checkout";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { Effect, Option } from "effect";
import { catchRecoverableCause } from "../../shared/recoverable-cause";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { WithdrawalRepository } from "../withdrawal/backend/withdrawal.repository";
import type { EntryPackStatus } from "./backend/entry-pack-status";

/**
 * Reads an already-recorded pass withdrawal refund for the authorized site
 * status lookup. Only eligible statuses with explicit site opt-in read the
 * withdrawal repository, and only the verified active owner receives its
 * refund amount. Read failures degrade cleanly without disclosing anything.
 */
export const readPassStatusRecordedRefund = Effect.fn(
  "passes.readPassStatusRecordedRefund"
)(function* (input: {
  readonly status: EntryPackStatus;
  readonly viewer: "buyer" | "site";
  readonly includeRecordedWithdrawal: true | undefined;
}): Effect.fn.Return<
  Money | undefined,
  never,
  CurrentCustomerAccount | WithdrawalRepository
> {
  if (
    input.includeRecordedWithdrawal !== true ||
    input.viewer !== "site" ||
    !isPassWithdrawalStatus(input.status)
  ) {
    return undefined;
  }

  const account = yield* CurrentCustomerAccount;
  const session = yield* account.requireActive.pipe(
    catchRecoverableCause(() => Effect.succeed(undefined))
  );
  if (!session) return undefined;

  const contract = {
    kind: input.status.entryCount === null ? "unlimited-pass" : "entry-pack",
    id: input.status.orderId,
  } as const;
  const repository = yield* WithdrawalRepository;
  const recorded = yield* repository
    .findByContract(contract)
    .pipe(
      catchRecoverableCause(() =>
        Effect.logWarning("Recorded pass withdrawal could not be read").pipe(
          Effect.as(Option.none())
        )
      )
    );
  if (Option.isNone(recorded)) return undefined;
  if (recorded.value.accountId !== session.accountId) return undefined;

  const { value, exponent, currency } = recorded.value.refundAmount;
  return { value, exponent, currency };
});
