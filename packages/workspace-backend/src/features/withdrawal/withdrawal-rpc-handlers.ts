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
import { ConfiguredCloudTasksPublisher } from "../../shared/backend/queue/configured-cloud-tasks-publisher";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { catchRecoverableCause } from "../../shared/recoverable-cause";
import { waitWithinRequest } from "../../shared/request-time";
import { accountAccessRefused } from "../account/account-rpc-handlers";
import { AccountFeatureWithheldError } from "../account/backend/account-feature-withheld";
import { checkoutAccountAuthentication } from "../checkout/checkout-discount-runtime";
import { StandaloneFeatureFlagSourcesLayer } from "../feature-flags/backend/standalone-feature-flag-sources";
import { handOverRecordedWithdrawal } from "./backend/recorded-withdrawal-hand-off";
import {
  type ContractWithdrawal,
  WithdrawalRepository,
} from "./backend/withdrawal.repository";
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
 * recorded withdrawal (`recorded: true`) is then handed to the worker on an
 * ordinary host. A verified installed preview enforces its release gates, and
 * settles through `settlement` in the request.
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
   * An installed preview queues no settlements, so it settles in the request.
   * An answer that runs out of time leaves the run going. Its host may then
   * pause it, with the locks it holds, until the next request; that holds up
   * synthetic contracts only.
   */
  const settleInRequest = Effect.fnUntraced(function* (
    { contract, submittedAt }: ContractWithdrawal,
    receiptEmail: string
  ) {
    if (!settlement)
      return yield* new WithdrawalUnavailableError({
        message: "Withdrawal settlement is unavailable.",
        cause: null,
      });
    const ended = yield* waitWithinRequest(
      Effect.flatMap(WithdrawalService, (withdrawals) =>
        withdrawals.settleRecorded({ contract, receiptEmail, submittedAt })
      ).pipe(Effect.provide(settlement))
    );
    if (Option.isNone(ended)) {
      yield* Effect.logWarning("Recorded withdrawal is still being settled");
    }
  });

  /**
   * The withdrawal is already recorded, so nothing here changes the answer.
   * The scheduled settlement finishes what a failure leaves.
   */
  const settle = Effect.fnUntraced(
    function* (
      host: "ordinary" | "installed",
      withdrawal: ContractWithdrawal,
      receiptEmail: string
    ) {
      if (host === "installed") {
        return yield* settleInRequest(withdrawal, receiptEmail);
      }
      yield* handOverRecordedWithdrawal(withdrawal).pipe(
        Effect.provide(WithdrawalRepository.Default)
      );
    },
    (effect, _host, { contract }) =>
      effect.pipe(
        catchRecoverableCause((cause) =>
          Effect.logWarning(
            "Recorded withdrawal left for the scheduled settlement"
          ).pipe(
            Effect.annotateLogs({ failureTag: settlementFailureTag(cause) })
          )
        ),
        Effect.annotateLogs({
          contractKind: contract.kind,
          contractId: contract.id,
        })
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
        return refusedAs(
          collectCacheInvalidation(
            onWithdrawalHost(ref, (host) =>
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
                    ? settle(host, withdrawal, receiptEmail)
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
        );
      },
    })
  );
};

export const WithdrawalRpcHandlers = makeWithdrawalRpcHandlers(
  recording,
  containerSettlement
).pipe(Layer.provide(ConfiguredCloudTasksPublisher));
