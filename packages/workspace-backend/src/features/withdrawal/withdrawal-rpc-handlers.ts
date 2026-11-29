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
import { ContainerDotypos } from "../../shared/container-dotypos";
import { AccountingDocumentSnapshots } from "../accounting/accounting-document-snapshots";
import { readAccountingSnapshotKeys } from "../accounting/accounting-snapshot-key.service";
import { accountAccessRefused } from "../account/account-rpc-handlers";
import { CurrentCustomerAccount } from "../account/backend/current-customer-account";
import { CustomerAccountContactService } from "../account/backend/customer-account-contact.service";
import { CustomerAccountLinkRepository } from "../account/backend/customer-account-link.repository";
import { CustomerAccountSections } from "../account/backend/customer-account-sections";
import { CustomerDotyposAdapter } from "../account/backend/customer-dotypos-adapter.service";
import { CustomerProfileService } from "../account/backend/customer-profile.service";
import { requireVerifiedSession } from "../account/backend/verified-customer-session";
import { checkoutAccountAuthentication } from "../checkout/checkout-discount-runtime";
import { EntryPackWithdrawalContracts } from "../passes/backend/entry-pack-withdrawal-contracts";
import { UnlimitedPassWithdrawalContracts } from "../passes/backend/unlimited-pass-withdrawal-contracts";
import { ReservationBookingDetails } from "../reservation/backend/reservation-booking-details";
import { ReservationWithdrawalContracts } from "../reservation/backend/reservation-withdrawal-contracts";
import type { WithdrawableContractRef } from "./withdrawable-contract";
import { WithdrawableContractReaders } from "./backend/withdrawable-contract-readers";
import { WithdrawalRepository } from "./backend/withdrawal.repository";
import {
  type WithdrawalFailure,
  WithdrawalRecording,
} from "./backend/withdrawal-recording";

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
      Layer.provide(readAccountingSnapshotKeys)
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

/** Refusals answer as outcomes; account failures as the account's refusal. */
const refusedAs = <A, R>(
  effect: Effect.Effect<A, WithdrawalFailure, R>
) =>
  effect.pipe(
    Effect.catchTags({
      CustomerAccountAccessError: (error) =>
        Effect.fail(accountAccessRefused(error)),
      WithdrawalUnavailableError: () => Effect.fail(new WithdrawalUnavailable()),
    })
  );

/**
 * Runs one withdrawal operation for the forwarded customer session under the
 * locale the website sent, as the website's local operation does.
 */
const forCustomer = <A, E, R>(
  operation: (input: {
    readonly accountId: Effect.Success<typeof requireVerifiedSession>["accountId"];
    readonly locale: (typeof Caller.Service)["locale"];
    readonly recording: WithdrawalRecording["Service"];
  }) => Effect.Effect<A, E, R>
) =>
  Effect.gen(function* () {
    const { locale } = yield* Caller;
    const user = yield* requireVerifiedSession;
    const service = yield* WithdrawalRecording;
    return yield* operation({ accountId: user.accountId, locale, recording: service });
  }).pipe(Effect.provide(recording));

const contractRef = (contract: {
  readonly kind: WithdrawableContractRef["kind"];
  readonly id: string;
}): WithdrawableContractRef => ({ kind: contract.kind, id: contract.id });

export const WithdrawalRpcHandlers = WithdrawalRpcs.toLayer(
  WithdrawalRpcs.of({
    "Withdrawals.quote": ({ contract }) =>
      refusedAs(
        forCustomer(({ accountId, locale, recording: service }) =>
          service.quote({ accountId, locale, contract: contractRef(contract) })
        ).pipe(
          Effect.map((quote) => ({
            status: "available" as const,
            quote: toWithdrawalQuoteData(quote),
          })),
          Effect.catchTag("WithdrawalRefusedError", ({ reason }) =>
            Effect.succeed({ status: "refused" as const, reason })
          )
        )
      ),
    "Withdrawals.record": ({ contract, refundTermsKey, customerName }) =>
      refusedAs(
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
          })
        )
      ),
  })
);
