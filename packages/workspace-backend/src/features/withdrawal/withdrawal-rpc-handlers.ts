import { CurrentCustomerSession } from "@deskohub/workspace-customer-api";
import {
  CustomerAccountAccessError,
  type CustomerAccountId,
  isCustomerAccountRefusal,
} from "@deskohub/workspace-domain/features/account/customer-account";
import {
  toWithdrawalQuoteData,
  toWithdrawalReceiptData,
} from "@deskohub/workspace-domain/features/withdrawal/withdrawal-read-model";
import {
  Caller,
  WithdrawalRpcs,
  WithdrawalUnavailable,
} from "@deskohub/workspace-rpc";
import { Cause, Effect, Layer, Option, Predicate } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { catchRecoverableCause } from "../../shared/recoverable-cause";
import {
  type RequestFollowUp,
  startRequestFollowUp,
} from "../../shared/request-follow-up";
import { accountAccessRefused } from "../account/account-rpc-handlers";
import { AccountFeatureWithheldError } from "../account/backend/account-feature-withheld";
import { checkoutAccountAuthentication } from "../checkout/checkout-discount-runtime";
import { StandaloneFeatureFlagSourcesLayer } from "../feature-flags/backend/standalone-feature-flag-sources";
import { WithdrawalService } from "./backend/withdrawal.service";
import {
  WithdrawalRecording,
  WithdrawalUnavailableError,
} from "./backend/withdrawal-recording";
import {
  ContainerWithdrawalRecording,
  ContainerWithdrawalService,
} from "./container-withdrawal-service";
import { onWithdrawalHost } from "./installed-withdrawal-host";
import type { WithdrawableContractRef } from "./withdrawable-contract";

const recording = ContainerWithdrawalRecording.pipe(
  Layer.provide(checkoutAccountAuthentication)
);

const containerSettlement = ContainerWithdrawalService.pipe(
  Layer.provide(
    Layer.mergeAll(
      checkoutAccountAuthentication,
      StandaloneFeatureFlagSourcesLayer
    )
  )
);

/**
 * Account failures answer as the account's refusal; a withheld release gate
 * answers as an unavailable withdrawal without logging an error; the ledger's,
 * a contract read's or the runtime's own failure logs and answers as an
 * unavailable withdrawal.
 */
const refusedAs = answerFailure(
  (error) =>
    error instanceof CustomerAccountAccessError
      ? accountAccessRefused(error)
      : new WithdrawalUnavailable(),
  (error) =>
    error instanceof AccountFeatureWithheldError ||
    isCustomerAccountRefusal(error)
);

const contractRef = (contract: {
  readonly kind: WithdrawableContractRef["kind"];
  readonly id: string;
}): WithdrawableContractRef => ({ kind: contract.kind, id: contract.id });

const settlementFailureTag = (cause: Cause.Cause<unknown>): string =>
  Option.match(Cause.findErrorOption(cause), {
    onSome: (error) =>
      Predicate.hasProperty(error, "_tag") && Predicate.isString(error._tag)
        ? error._tag
        : "failure",
    onNone: () => "defect",
  });

/**
 * The withdrawal RPCs over `recording`: each runs for the session the
 * customer middleware verified, under the locale the website sent. A newly
 * recorded withdrawal (`recorded: true`) is then settled through `settlement`
 * on every host. A verified installed preview also enforces its release gates.
 */
export const makeWithdrawalRpcHandlers = <
  E,
  R,
  SettlementError = never,
  SettlementServices = never,
>(
  recording: Layer.Layer<WithdrawalRecording, E, R>,
  settlement?: Layer.Layer<
    WithdrawalService,
    SettlementError,
    SettlementServices
  >
) => {
  const forCustomer = <A, E2, R2>(
    operation: (input: {
      readonly accountId: CustomerAccountId;
      readonly locale: (typeof Caller.Service)["locale"];
      readonly recording: WithdrawalRecording["Service"];
    }) => Effect.Effect<A, E2, R2>
  ) =>
    Effect.gen(function* () {
      const { locale } = yield* Caller;
      const { accountId } = yield* CurrentCustomerSession;
      const service = yield* WithdrawalRecording;
      return yield* operation({
        accountId,
        locale,
        recording: service,
      });
    });

  /**
   * The withdrawal is already recorded, so nothing here changes the answer.
   * The receipt goes out first, and the scheduled settlement finishes what a
   * failure or the end of the request's time leaves.
   */
  const settle = Effect.fn("withdrawals.settleInRequest")(
    function* (
      input: {
        readonly contract: WithdrawableContractRef;
        readonly receiptEmail: string;
        readonly submittedAt: Temporal.Instant;
      },
      _withinRequest: RequestFollowUp
    ) {
      if (!settlement)
        return yield* new WithdrawalUnavailableError({
          message: "Withdrawal settlement is unavailable.",
          cause: null,
        });
      yield* Effect.flatMap(WithdrawalService, (withdrawals) =>
        withdrawals.settleRecorded(input)
      ).pipe(Effect.provide(settlement));
    },
    (effect, { contract }, withinRequest) =>
      withinRequest(effect).pipe(
        catchRecoverableCause((cause) =>
          Effect.logWarning(
            "Recorded withdrawal left for the scheduled settlement"
          ).pipe(
            Effect.annotateLogs({
              contractKind: contract.kind,
              contractId: contract.id,
              failureTag: settlementFailureTag(cause),
            })
          )
        )
      )
  );

  return WithdrawalRpcs.toLayer(
    WithdrawalRpcs.of({
      "Withdrawals.quote": ({ contract }) => {
        const ref = contractRef(contract);
        return refusedAs(
          onWithdrawalHost(ref, () =>
            forCustomer(({ accountId, locale, recording: service }) =>
              service.quote({ accountId, locale, contract: ref })
            ).pipe(
              Effect.map((quoted) => ({
                status: "available" as const,
                quote: toWithdrawalQuoteData(quoted),
              })),
              Effect.catchTag("WithdrawalRefusedError", ({ reason }) =>
                Effect.succeed({ status: "refused" as const, reason })
              ),
              Effect.provide(recording)
            )
          )
        );
      },
      "Withdrawals.record": ({ contract, refundTermsKey, customerName }) => {
        const ref = contractRef(contract);
        return Effect.flatMap(startRequestFollowUp, (withinRequest) =>
          refusedAs(
            collectCacheInvalidation(
              onWithdrawalHost(ref, () =>
                forCustomer(({ accountId, locale, recording: service }) =>
                  service.record({
                    accountId,
                    locale,
                    contract: ref,
                    ...(refundTermsKey !== undefined && { refundTermsKey }),
                    ...(customerName !== undefined && { customerName }),
                  })
                ).pipe(
                  Effect.tap(({ withdrawal, recorded, receiptEmail }) =>
                    recorded
                      ? settle(
                          {
                            contract: ref,
                            receiptEmail,
                            submittedAt: withdrawal.submittedAt,
                          },
                          withinRequest
                        )
                      : Effect.void
                  ),
                  Effect.map(({ withdrawal, recorded, receiptEmail }) => ({
                    status: "withdrawn" as const,
                    recorded,
                    receipt: toWithdrawalReceiptData({
                      withdrawalId: withdrawal.id,
                      submittedAt: withdrawal.submittedAt,
                      refundAmount: withdrawal.refundAmount,
                      receiptEmail,
                    }),
                  })),
                  Effect.catchTags({
                    WithdrawalRefusedError: ({ reason }) =>
                      Effect.succeed({ status: "refused" as const, reason }),
                    WithdrawalNameRequiredError: () =>
                      Effect.succeed({ status: "name_required" as const }),
                    WithdrawalRefundChangedError: ({ quote }) =>
                      Effect.succeed({
                        status: "refund_changed" as const,
                        quote: toWithdrawalQuoteData(quote),
                      }),
                  }),
                  Effect.provide(recording)
                )
              )
            )
          )
        );
      },
    })
  );
};

export const WithdrawalRpcHandlers = makeWithdrawalRpcHandlers(
  recording,
  containerSettlement
);
