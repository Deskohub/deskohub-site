import { Layer } from "effect";
import { WorkspaceDatabase } from "../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../db/postgres-advisory-lock";
import { CustomerAccountContactService } from "../features/account/backend/customer-account-contact.service";
import { CustomerAccountSections } from "../features/account/backend/customer-account-sections";
import { CustomerAuthentication } from "../features/account/backend/customer-authentication.service";
import { AccountingStorage } from "../features/accounting/accounting-storage";
import { InvoiceCancellationService } from "../features/accounting/invoice-cancellation.service";
import { StandaloneFeatureFlagSourcesLayer } from "../features/feature-flags/backend/standalone-feature-flag-sources";
import { EntryPackWithdrawals } from "../features/passes/backend/entry-pack-withdrawals";
import { UnlimitedPassWithdrawals } from "../features/passes/backend/unlimited-pass-withdrawals";
import { ReservationCancellation } from "../features/reservation/backend/reservation-cancellation.service";
import { ReservationWithdrawalContracts } from "../features/reservation/backend/reservation-withdrawal-contracts";
import { ReservationWithdrawals } from "../features/reservation/backend/reservation-withdrawals";
import { SeatingMapReleaseGate } from "../features/reservation/backend/seating-map-release-gate";
import { WorkspaceReservationRepository } from "../features/reservation/backend/workspace-reservation.repository";
import { WorkspaceReservationService } from "../features/reservation/backend/workspace-reservation.service";
import { WithdrawableContractFamilies } from "../features/withdrawal/backend/withdrawable-contract-families";
import { WithdrawalRepository } from "../features/withdrawal/backend/withdrawal.repository";
import { WithdrawalService } from "../features/withdrawal/backend/withdrawal.service";
import {
  withdrawalContractReaderFamilies,
  withdrawalContractReaders,
} from "../features/withdrawal/backend/withdrawal-contract-readers";
import { WithdrawalEmails } from "../features/withdrawal/backend/withdrawal-emails.service";
import { WithdrawalRecording } from "../features/withdrawal/backend/withdrawal-recording";
import { WorkspaceServerAnalyticsLayer } from "../shared/backend/analytics/workspace-server-analytics";
import { WorkspaceDotyposLayer } from "../shared/backend/config/dotypos.config";
import { WorkspaceEmailLayer } from "../shared/backend/config/email.config";

const reservations = WorkspaceReservationRepository.Default;

/** Reservation reads and writes over Dotypos, gated from PostHog without Next.js. */
const reservationService = WorkspaceReservationService.Default.pipe(
  Layer.provide(
    SeatingMapReleaseGate.Live.pipe(
      Layer.provide(StandaloneFeatureFlagSourcesLayer)
    )
  ),
  Layer.provideMerge(reservations)
);

const cancellation = ReservationCancellation.Default.pipe(
  Layer.provideMerge(reservationService)
);

const contractFamilies = WithdrawableContractFamilies.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      ReservationWithdrawals.Default.pipe(
        Layer.provide(
          Layer.merge(
            cancellation,
            ReservationWithdrawalContracts.ForProvidedDotypos
          )
        )
      ),
      EntryPackWithdrawals.Default.pipe(Layer.provide(cancellation)),
      UnlimitedPassWithdrawals.Default.pipe(
        Layer.provide(AccountingStorage.Live)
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
);

const sections = CustomerAccountSections.ForProvidedAuthentication.pipe(
  Layer.provide(CustomerAuthentication.NoSession)
);

/**
 * Customers' withdrawals for the scheduler worker's settlement run: the
 * deployment's database, Dotypos, Resend and PostHog, with no customer
 * session. Each provider reads its config when the layer is built, so build
 * it per run.
 */
export const WorkerWithdrawalServiceLive = WithdrawalService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      WithdrawalEmails.Default.pipe(
        Layer.provide(
          WorkspaceEmailLayer.pipe(
            Layer.provideMerge(WorkspaceServerAnalyticsLayer)
          )
        )
      ),
      contractFamilies,
      WithdrawalRecording.Default.pipe(
        Layer.provide(withdrawalContractReaders),
        Layer.provide(
          CustomerAccountContactService.ForProvidedAuthentication.pipe(
            Layer.provide(CustomerAuthentication.NoSession)
          )
        )
      )
    ).pipe(
      Layer.provideMerge(Layer.mergeAll(WithdrawalRepository.Default, sections))
    )
  ),
  Layer.provide(
    Layer.mergeAll(
      WorkspaceDatabase.Default,
      WorkspaceDatabaseAdvisoryLock.Default,
      WorkspaceDotyposLayer
    )
  )
);
