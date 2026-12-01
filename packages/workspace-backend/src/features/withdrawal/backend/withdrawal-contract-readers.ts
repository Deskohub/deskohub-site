import { Layer } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { WorkspaceDotyposLayer } from "../../../shared/backend/config/dotypos.config";
import { AccountingStorage } from "../../accounting/accounting-storage";
import { EntryPackWithdrawalContracts } from "../../passes/backend/entry-pack-withdrawal-contracts";
import { UnlimitedPassWithdrawalContracts } from "../../passes/backend/unlimited-pass-withdrawal-contracts";
import { ReservationBookingDetails } from "../../reservation/backend/reservation-booking-details";
import { ReservationWithdrawalContracts } from "../../reservation/backend/reservation-withdrawal-contracts";
import { WorkspaceReservationRepository } from "../../reservation/backend/workspace-reservation.repository";
import { WithdrawableContractReaders } from "./withdrawable-contract-readers";

/**
 * Every family's withdrawal reader as the website runs it locally: over the
 * Workspace database, its Dotypos client and the accounting snapshots.
 */
export const withdrawalContractReaderFamilies = Layer.mergeAll(
  ReservationWithdrawalContracts.ForProvidedDotypos,
  EntryPackWithdrawalContracts.Default.pipe(
    Layer.provide(
      ReservationBookingDetails.Default.pipe(
        Layer.provide(WorkspaceReservationRepository.Default)
      )
    )
  ),
  UnlimitedPassWithdrawalContracts.Default
).pipe(
  Layer.provide(Layer.mergeAll(AccountingStorage.Live, WorkspaceDotyposLayer)),
  Layer.provide(WorkspaceDatabase.Default)
);

/** The registry of the readers above, for the withdrawal recording. */
export const withdrawalContractReaders =
  WithdrawableContractReaders.Default.pipe(
    Layer.provide(withdrawalContractReaderFamilies)
  );
