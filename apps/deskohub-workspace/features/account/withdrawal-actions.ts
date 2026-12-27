"use server";

import { Effect, Schema } from "effect";
import type {
  FlattenedValidationErrors,
  SafeActionResult,
  ValidationErrors,
} from "next-safe-action";
import { accountActionError } from "@/features/account/account-action-guards";
import {
  AccountFeatureWithheldError,
  requireAccountFeature,
} from "@/features/account/backend/account-feature-withheld";
import { CustomerAccountAccessError } from "@/features/account/customer-account";
import { type Locale, m } from "@/features/i18n";
import { orderIdSchema } from "@/features/order";
import { CoworkPassesReleaseGate } from "@/features/passes/backend/cowork-passes-release-gate";
import { CoworkPassesReleaseGateRequest } from "@/features/passes/backend/cowork-passes-release-gate.server";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { WithdrawalReleaseGate } from "@/features/withdrawal/backend/withdrawal-release-gate";
import { WithdrawalReleaseGateRequest } from "@/features/withdrawal/backend/withdrawal-release-gate.server";
import {
  quoteWithdrawalWithTransport,
  type WithdrawalQuoteResult,
  withdrawWithTransport,
} from "@/features/withdrawal/backend/withdrawal-transport.server";
import type { WithdrawableContractRef } from "@/features/withdrawal/withdrawable-contract";
import type { WithdrawalAccountError } from "@/features/withdrawal/withdrawal-account-error";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";
import { PublicSafeActionError } from "@/shared/utils/safe-action-client";

export type {
  WithdrawalQuoteResult,
  WithdrawalResult,
} from "@/features/withdrawal/backend/withdrawal-transport.server";

const withdrawalContractSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("reservation"),
    orderId: workspaceReservationIdSchema,
  }),
  Schema.Struct({
    kind: Schema.Literals(["entry-pack", "unlimited-pass"]),
    orderId: orderIdSchema,
  }),
]);

const withdrawalQuoteSchema = Schema.toStandardSchemaV1(
  Schema.Struct({ contract: withdrawalContractSchema }),
  { parseOptions: { errors: "all", onExcessProperty: "error" } }
);

const withdrawalStatementSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    contract: withdrawalContractSchema,
    refundTermsKey: Schema.optionalKey(Schema.String),
    customerName: Schema.optionalKey(Schema.String),
  }),
  { parseOptions: { errors: "all", onExcessProperty: "error" } }
);

/**
 * Runs a withdrawal operation for the signed-in customer while the online
 * withdrawal function is released; a closed gate reads as "unavailable".
 * Refusals are result data the client acts on; account failures read as the
 * account's errors, and anything else as the runtime's unexpected failure.
 */
const whileReleased = <A, E>(
  locale: Locale,
  kind: WithdrawableContractRef["kind"],
  operation: Effect.Effect<A, E>
) =>
  Effect.gen(function* () {
    yield* requireAccountFeature("withdrawal", WithdrawalReleaseGate.isOpen);
    if (kind !== "reservation") {
      yield* requireAccountFeature(
        "withdrawal",
        CoworkPassesReleaseGate.isOpen.pipe(
          Effect.provide(CoworkPassesReleaseGateRequest)
        )
      );
    }
    return yield* operation;
  }).pipe(
    Effect.catchIf(
      (error) =>
        error instanceof CustomerAccountAccessError ||
        error instanceof AccountFeatureWithheldError,
      (error) => Effect.fail(accountActionError(locale)(error))
    ),
    Effect.provide(WithdrawalReleaseGateRequest)
  );

/** The account error that asking again doesn't change, if that is the cause. */
const lastingAccountError = (
  cause: unknown
): WithdrawalAccountError | undefined => {
  if (!(cause instanceof CustomerAccountAccessError)) return undefined;
  if (cause.reason === "unauthenticated") return "session-expired";
  return cause.reason === "link-required" &&
    cause.linkReason === "deletion-requested"
    ? "deletion-requested"
    : undefined;
};

const quoteContractWithdrawalAction = defineWorkspaceAction(
  {
    operation: "account.quote-contract-withdrawal",
    schema: withdrawalQuoteSchema,
    fallback: m.withdrawalLoadFailed,
  },
  ({ contract }, { locale }) =>
    whileReleased(
      locale,
      contract.kind,
      quoteWithdrawalWithTransport(locale, {
        kind: contract.kind,
        id: contract.orderId,
      })
    ).pipe(
      // A server error is only its message, so a lasting account error leaves
      // the action as data, and `quoteContractWithdrawal` names it.
      Effect.catch((error) => {
        const accountError =
          error instanceof PublicSafeActionError
            ? lastingAccountError(error.cause)
            : undefined;
        return accountError
          ? Effect.succeed({
              status: "account_error" as const,
              accountError,
              message: error.message,
            })
          : Effect.fail(error);
      })
    )
);

const withdrawFromContractAction = defineWorkspaceAction(
  {
    operation: "account.withdraw-from-contract",
    schema: withdrawalStatementSchema,
  },
  ({ contract, ...statement }, { locale }) =>
    whileReleased(
      locale,
      contract.kind,
      withdrawWithTransport(
        locale,
        { kind: contract.kind, id: contract.orderId },
        statement
      )
    )
);

/**
 * An account error reads as a server error, as pages from before
 * `accountError` expect, and is named beside it for `canRetryQuote`.
 */
export const quoteContractWithdrawal = async (
  ...args: Parameters<typeof quoteContractWithdrawalAction>
): Promise<
  SafeActionResult<
    string,
    typeof withdrawalQuoteSchema,
    FlattenedValidationErrors<ValidationErrors<typeof withdrawalQuoteSchema>>,
    WithdrawalQuoteResult
  >
> => {
  "use server";
  const answer = await quoteContractWithdrawalAction(...args);
  if (answer.data === undefined) return answer;
  const { data } = answer;
  if (data.status !== "account_error") return { data };
  const refusal = {
    serverError: data.message,
    accountError: data.accountError,
  };
  return refusal;
};

export const withdrawFromContract: typeof withdrawFromContractAction = async (
  ...args: Parameters<typeof withdrawFromContractAction>
) => {
  "use server";
  return await withdrawFromContractAction(...args);
};
