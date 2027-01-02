import { Layer } from "effect";
import { ReportedWorkspaceEmail } from "../../shared/backend/config/reported-email.config";
import { ContainerDotypos } from "../../shared/container-dotypos";
import { AccountingStorage } from "../accounting/accounting-storage";
import { InvoiceCancellationService } from "../accounting/invoice-cancellation.service";
import {
  ContainerAccountContact,
  ContainerAccountSections,
} from "../customer-api/container-customer-account";
import { EntryPackWithdrawals } from "../passes/backend/entry-pack-withdrawals";
import { UnlimitedPassWithdrawals } from "../passes/backend/unlimited-pass-withdrawals";
import { ReservationCancellation } from "../reservation/backend/reservation-cancellation.service";
import { ReservationWithdrawals } from "../reservation/backend/reservation-withdrawals";
import { SeatingMapReleaseGate } from "../reservation/backend/seating-map-release-gate";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { WorkspaceReservationService } from "../reservation/backend/workspace-reservation.service";
import { WithdrawableContractFamilies } from "./backend/withdrawable-contract-families";
import { WithdrawalRepository } from "./backend/withdrawal.repository";
import { WithdrawalService } from "./backend/withdrawal.service";
import { withdrawalContractReadersOverServices } from "./backend/withdrawal-contract-readers";
import { WithdrawalEmails } from "./backend/withdrawal-emails.service";
import { WithdrawalRecording } from "./backend/withdrawal-recording";

const reservationService = WorkspaceReservationService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspaceReservationRepository.Default,
      ContainerDotypos,
      SeatingMapReleaseGate.Live
    )
  )
);

const cancellation = ReservationCancellation.Default.pipe(
  Layer.provide(reservationService),
  Layer.provideMerge(WorkspaceReservationRepository.Default),
  Layer.provide(ContainerDotypos)
);

const containerWithdrawalContractReaders =
  withdrawalContractReadersOverServices.pipe(
    Layer.provide(
      Layer.merge(AccountingStorage.LiveOverDatabase, ContainerDotypos)
    )
  );

const recordingOverShared = WithdrawalRecording.Default.pipe(
  Layer.provide(
    Layer.mergeAll(containerWithdrawalContractReaders, ContainerAccountContact)
  )
);

/**
 * Container withdrawal recording over the caller's database, advisory lock,
 * review accounts and customer authentication, using the host's Dotypos and
 * accounting snapshot storage.
 */
export const ContainerWithdrawalRecording = recordingOverShared.pipe(
  Layer.provide(
    Layer.mergeAll(WithdrawalRepository.Default, ContainerAccountSections)
  )
);

/**
 * Provider-aware customer `WithdrawalService` over the caller's database,
 * advisory lock, review accounts, customer authentication and feature-flag
 * sources. Shared by the customer HTTP API and verified installed preview
 * withdrawal RPCs.
 */
export const ContainerWithdrawalService = WithdrawalService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      WithdrawalEmails.Default.pipe(
        Layer.provide(ReportedWorkspaceEmail.LiveOverDatabase)
      ),
      WithdrawableContractFamilies.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            ReservationWithdrawals.Default.pipe(Layer.provide(cancellation)),
            EntryPackWithdrawals.Default.pipe(Layer.provide(cancellation)),
            UnlimitedPassWithdrawals.Default.pipe(
              Layer.provide(ContainerDotypos)
            )
          ).pipe(Layer.provide(InvoiceCancellationService.LiveOverDatabase))
        )
      ),
      recordingOverShared
    ).pipe(
      Layer.provideMerge(
        Layer.mergeAll(WithdrawalRepository.Default, ContainerAccountSections)
      )
    )
  )
);
