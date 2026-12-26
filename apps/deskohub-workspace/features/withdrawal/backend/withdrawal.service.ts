import { InvoiceCancellationService } from "@deskohub/workspace-backend/features/accounting/invoice-cancellation.service";
import { EntryPackWithdrawals } from "@deskohub/workspace-backend/features/passes/backend/entry-pack-withdrawals";
import { UnlimitedPassWithdrawals } from "@deskohub/workspace-backend/features/passes/backend/unlimited-pass-withdrawals";
import { WithdrawableContractFamilies } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawable-contract-families";
import { WithdrawalRepository } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.repository";
import { WithdrawalService as Withdrawals } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal.service";
import {
  withdrawalContractReaderFamilies,
  withdrawalContractReaders,
} from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal-contract-readers";
import { WithdrawalRecording } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal-recording";
import { Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  CustomerAccountContactService,
  CustomerAccountSections,
} from "@/features/account";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { AccountingStorage } from "@/features/accounting/backend/accounting-storage";
import { ReservationCancellation } from "@/features/reservation/backend/reservation-cancellation.service";
import { ReservationWithdrawals } from "@/features/reservation/backend/reservation-withdrawals";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { WithdrawalEmails } from "./withdrawal-emails.service";

export {
  WithdrawalNameRequiredError,
  WithdrawalRefundChangedError,
  WithdrawalRefusedError,
  WithdrawalUnavailableError,
} from "./withdrawal-recording";

/** Customers' withdrawals, wired to the workspace app's adapters. */
export class WithdrawalService extends Withdrawals {
  /** The service over the authentication the channel provides. */
  static ForProvidedAuthentication = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WithdrawalEmails.Live,
        WithdrawableContractFamilies.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              ReservationWithdrawals.Live,
              EntryPackWithdrawals.Default.pipe(
                Layer.provide(ReservationCancellation.Live)
              ),
              UnlimitedPassWithdrawals.Default.pipe(
                Layer.provide(AccountingStorage.Live),
                Layer.provide(WorkspaceDotyposLayer),
                Layer.provide(WorkspaceDatabaseAdvisoryLock.Default)
              )
            ).pipe(
              Layer.provide(
                Layer.merge(
                  withdrawalContractReaderFamilies,
                  InvoiceCancellationService.LiveOverDatabase
                )
              )
            )
          )
        ),
        WithdrawalRecording.Default.pipe(
          Layer.provide(withdrawalContractReaders),
          Layer.provide(CustomerAccountContactService.ForProvidedAuthentication)
        )
      ).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            WithdrawalRepository.Default,
            CustomerAccountSections.ForProvidedAuthentication
          )
        )
      )
    ),
    Layer.provide(WorkspaceDatabase.Default)
  );

  /** The service reading the browser session. */
  static Live = this.ForProvidedAuthentication.pipe(
    Layer.provide(CustomerAuthentication.Default)
  );
}
