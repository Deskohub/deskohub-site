import "server-only";

import { AccountAccessRefused } from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { updateTag } from "next/cache";
import { accountFailure } from "@/features/account/backend/account-transport.server";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { requireVerifiedSession } from "@/features/account/backend/verified-customer-session";
import type { Locale } from "@/features/i18n";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { accountBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import type { WithdrawableContractRef } from "../withdrawable-contract";
import { withdrawalIdSchema } from "../withdrawal-identifiers";
import {
  toWithdrawalQuoteData,
  toWithdrawalReceiptData,
  type WithdrawalQuoteData,
  type WithdrawalReceiptData,
  type WithdrawalRefusal,
} from "../withdrawal-read-model";
import { WithdrawalService } from "./withdrawal.service";
import { WithdrawalUnavailableError } from "./withdrawal-recording";

/** The quote, or why the customer can't withdraw from the contract now. */
export type WithdrawalQuoteResult =
  | { readonly status: "available"; readonly quote: WithdrawalQuoteData }
  | { readonly status: "refused"; readonly reason: WithdrawalRefusal };

/**
 * The receipt, why the withdrawal wasn't accepted, or that the statement
 * needs the customer's name (the profile has none and none was typed).
 */
export type WithdrawalResult =
  | { readonly status: "withdrawn"; readonly receipt: WithdrawalReceiptData }
  | { readonly status: "refund_changed"; readonly quote: WithdrawalQuoteData }
  | { readonly status: "refused"; readonly reason: WithdrawalRefusal }
  | { readonly status: "name_required" };

/** What the customer confirmed: the quoted refund terms and a typed name. */
export type WithdrawalStatement = {
  readonly refundTermsKey?: string;
  readonly customerName?: string;
};

const withdrawalLayer = Layer.mergeAll(
  WithdrawalService.Live,
  CustomerAuthentication.Default
);

/** The signed-in customer's withdrawal service, as the website runs it. */
const withSignedInCustomer = <A, E>(
  use: (
    withdrawals: WithdrawalService["Service"],
    accountId: Effect.Success<typeof requireVerifiedSession>["accountId"]
  ) => Effect.Effect<A, E>
) =>
  Effect.gen(function* () {
    const user = yield* requireVerifiedSession;
    const withdrawals = yield* WithdrawalService;
    return yield* use(withdrawals, user.accountId);
  }).pipe(Effect.provide(withdrawalLayer));

/**
 * A remote account or caller refusal reads as the account sections raise it;
 * the ledger's own failure, like any transport or preview failure, as an
 * unavailable withdrawal.
 */
const remoteFailure = (error: { readonly _tag: string }) =>
  error instanceof AccountAccessRefused || error._tag.startsWith("Caller")
    ? accountFailure(error)
    : new WithdrawalUnavailableError({
        message: "The Workspace backend could not serve the withdrawal.",
        cause: error,
      });

/** Expires the cache tags the backend mutation invalidated. */
const expireTags = (tags: ReadonlyArray<string>) =>
  Effect.sync(() => {
    for (const tag of tags) updateTag(tag);
  });

/** Runs one withdrawal RPC as the signed-in customer of this request. */
const callWithdrawals = <A, E extends { readonly _tag: string }>(
  locale: Locale,
  use: Parameters<typeof withWorkspaceRpcClient<A, E>>[2]
) =>
  Effect.gen(function* () {
    const { preview } = yield* accountBackend;
    const headers = yield* currentRequestHeaders;
    return yield* withWorkspaceRpcClient(
      RequestCaller.customer(headers, locale),
      preview,
      use,
      "protected-reservation"
    );
  }).pipe(Effect.mapError(remoteFailure));

/** The signed-in customer's quote for withdrawing from the contract now. */
export const quoteWithdrawalWithTransport = Effect.fnUntraced(function* (
  locale: Locale,
  contract: WithdrawableContractRef
) {
  const { transport } = yield* accountBackend.pipe(
    Effect.mapError(remoteFailure)
  );
  if (transport === "local") {
    return yield* withSignedInCustomer((withdrawals, accountId) =>
      withdrawals.quote({ accountId, locale, contract })
    ).pipe(
      Effect.map(
        (quote): WithdrawalQuoteResult => ({
          status: "available",
          quote: toWithdrawalQuoteData(quote),
        })
      ),
      Effect.catchTag("WithdrawalRefusedError", ({ reason }) =>
        Effect.succeed<WithdrawalQuoteResult>({ status: "refused", reason })
      )
    );
  }
  return yield* callWithdrawals(locale, (client) =>
    client.quoteWithdrawal({ contract })
  );
});

/**
 * Submits the signed-in customer's withdrawal statement. Over RPC the
 * backend records it under the account hold; the website then settles the
 * withdrawal this submission recorded, as the local submission does.
 */
export const withdrawWithTransport = Effect.fnUntraced(function* (
  locale: Locale,
  contract: WithdrawableContractRef,
  statement: WithdrawalStatement
) {
  const { transport } = yield* accountBackend.pipe(
    Effect.mapError(remoteFailure)
  );
  if (transport === "local") {
    return yield* withSignedInCustomer((withdrawals, accountId) =>
      withdrawals.withdraw({ accountId, locale, contract, ...statement })
    ).pipe(
      Effect.map(
        (receipt): WithdrawalResult => ({
          status: "withdrawn",
          receipt: toWithdrawalReceiptData(receipt),
        })
      ),
      Effect.catchTags({
        WithdrawalRefusedError: ({ reason }) =>
          Effect.succeed<WithdrawalResult>({ status: "refused", reason }),
        WithdrawalNameRequiredError: () =>
          Effect.succeed<WithdrawalResult>({ status: "name_required" }),
        WithdrawalRefundChangedError: ({ quote }) =>
          Effect.succeed<WithdrawalResult>({
            status: "refund_changed",
            quote: toWithdrawalQuoteData(quote),
          }),
      })
    );
  }
  const { result: outcome, invalidated } = yield* callWithdrawals(
    locale,
    (client) => client.recordWithdrawal({ contract, ...statement })
  );
  yield* expireTags(invalidated);
  if (outcome.status !== "withdrawn") return outcome;
  const { recorded, receipt } = outcome;
  if (recorded) {
    // A settlement that can't start here is retried once its claim lapses.
    yield* Effect.flatMap(WithdrawalService, (withdrawals) =>
      withdrawals.settleRecorded({
        contract,
        receiptEmail: receipt.receiptEmail,
        submittedAt: Temporal.Instant.from(receipt.submittedAt),
      })
    ).pipe(
      Effect.provide(withdrawalLayer),
      Effect.catch((error) =>
        Effect.logWarning("Recorded withdrawal could not be settled now").pipe(
          Effect.annotateLogs({ failureTag: error._tag })
        )
      )
    );
  }
  return {
    status: "withdrawn",
    receipt: {
      ...receipt,
      withdrawalId: withdrawalIdSchema.make(receipt.withdrawalId),
    },
  } satisfies WithdrawalResult;
});
