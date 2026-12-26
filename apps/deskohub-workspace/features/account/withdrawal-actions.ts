"use server";

import { Effect, Schema } from "effect";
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
  withdrawWithTransport,
} from "@/features/withdrawal/backend/withdrawal-transport.server";
import type { WithdrawableContractRef } from "@/features/withdrawal/withdrawable-contract";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";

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

export const quoteContractWithdrawal: typeof quoteContractWithdrawalAction =
  async (...args: Parameters<typeof quoteContractWithdrawalAction>) => {
    "use server";
    return await quoteContractWithdrawalAction(...args);
  };

export const withdrawFromContract: typeof withdrawFromContractAction = async (
  ...args: Parameters<typeof withdrawFromContractAction>
) => {
  "use server";
  return await withdrawFromContractAction(...args);
};
