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

const withdrawalContractReaderFamilies = Layer.mergeAll(
  ReservationWithdrawalContracts.ForProvidedDotypos,
  EntryPackWithdrawalContracts.Default.pipe(
    Layer.provide(
      ReservationBookingDetails.Default.pipe(
        Layer.provide(WorkspaceReservationRepository.Default)
      )
    )
  ),
  UnlimitedPassWithdrawalContracts.Default
);

/** All contract readers use the host's database, Dotypos and accounting snapshots. */
export const withdrawalContractReadersOverServices =
  WithdrawableContractReaders.Default.pipe(
    Layer.provide(withdrawalContractReaderFamilies)
  );

/** Contract readers for withdrawals the website records locally. */
export const withdrawalContractReaders =
  withdrawalContractReadersOverServices.pipe(
    Layer.provide(Layer.merge(AccountingStorage.Live, WorkspaceDotyposLayer)),
    Layer.provide(WorkspaceDatabase.Default)
  );
