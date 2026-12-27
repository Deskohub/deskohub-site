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
import { Effect, Layer } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { accountAccessRefused } from "../account/account-rpc-handlers";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountContactService } from "../account/backend/customer-account-contact.service";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerDotyposAdapter } from "../account/backend/customer-dotypos-adapter.service";
import { CustomerProfileService } from "../account/backend/customer-profile.service";
import { AccountingDocumentSnapshots } from "../accounting/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "../accounting/accounting-snapshot-key.service";
import { checkoutAccountAuthentication } from "../checkout/checkout-discount-runtime";
import { EntryPackWithdrawalContracts } from "../passes/backend/entry-pack-withdrawal-contracts";
import { UnlimitedPassWithdrawalContracts } from "../passes/backend/unlimited-pass-withdrawal-contracts";
import { ReservationBookingDetails } from "../reservation/backend/reservation-booking-details";
import { ReservationWithdrawalContracts } from "../reservation/backend/reservation-withdrawal-contracts";
import { WithdrawableContractReaders } from "./backend/withdrawable-contract-readers";
import { WithdrawalRepository } from "./backend/withdrawal.repository";
import { WithdrawalRecording } from "./backend/withdrawal-recording";
import type { WithdrawableContractRef } from "./withdrawable-contract";

const readers = WithdrawableContractReaders.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      ReservationWithdrawalContracts.Live,
      EntryPackWithdrawalContracts.Default.pipe(
        Layer.provide(ReservationBookingDetails.Live)
      ),
      UnlimitedPassWithdrawalContracts.Default
    )
  ),
  Layer.provide(
    AccountingDocumentSnapshots.Default.pipe(
      Layer.provide(AccountingSnapshotKeyService.Default)
    )
  ),
  Layer.provide(ContainerDotypos)
);

const account = CustomerAccountContactService.Default.pipe(
  Layer.provide(CustomerProfileService.Default),
  Layer.provide(CurrentCustomerAccount.Default),
  Layer.provideMerge(CustomerAccountSections.Default),
  Layer.provide(CustomerAccountLinkRepository.Default),
  Layer.provide(CustomerDotyposAdapter.Default),
  Layer.provide(ContainerDotypos),
  Layer.provideMerge(checkoutAccountAuthentication)
);

const recording = WithdrawalRecording.Default.pipe(
  Layer.provide(Layer.mergeAll(WithdrawalRepository.Default, readers)),
  Layer.provideMerge(account)
);

/**
 * Account failures answer as the account's refusal; the ledger's, a
 * contract read's or the runtime's own failure as an unavailable withdrawal.
 */
const refusedAs = answerFailure(
  (error) =>
    error instanceof CustomerAccountAccessError
      ? accountAccessRefused(error)
      : new WithdrawalUnavailable(),
  isCustomerAccountRefusal
);

const contractRef = (contract: {
  readonly kind: WithdrawableContractRef["kind"];
  readonly id: string;
}): WithdrawableContractRef => ({ kind: contract.kind, id: contract.id });

/**
 * The withdrawal RPCs over `recording`: each runs for the session the
 * customer middleware verified, under the locale the website sent.
 */
export const makeWithdrawalRpcHandlers = <E, R>(
  recording: Layer.Layer<WithdrawalRecording, E, R>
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

  return WithdrawalRpcs.toLayer(
    WithdrawalRpcs.of({
      "Withdrawals.quote": ({ contract }) =>
        refusedAs(
          forCustomer(({ accountId, locale, recording: service }) =>
            service.quote({
              accountId,
              locale,
              contract: contractRef(contract),
            })
          ).pipe(
            Effect.map((quote) => ({
              status: "available" as const,
              quote: toWithdrawalQuoteData(quote),
            })),
            Effect.catchTag("WithdrawalRefusedError", ({ reason }) =>
              Effect.succeed({ status: "refused" as const, reason })
            ),
            Effect.provide(recording)
          )
        ),
      "Withdrawals.record": ({ contract, refundTermsKey, customerName }) =>
        refusedAs(
          collectCacheInvalidation(
            forCustomer(({ accountId, locale, recording: service }) =>
              service.record({
                accountId,
                locale,
                contract: contractRef(contract),
                ...(refundTermsKey !== undefined && { refundTermsKey }),
                ...(customerName !== undefined && { customerName }),
              })
            ).pipe(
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
        ),
    })
  );
};

export const WithdrawalRpcHandlers = makeWithdrawalRpcHandlers(recording);
