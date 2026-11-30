import type { WithdrawableContractKind } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import { Context, Effect, Layer } from "effect";
import { EntryPackWithdrawalContracts } from "../../passes/backend/entry-pack-withdrawal-contracts";
import { UnlimitedPassWithdrawalContracts } from "../../passes/backend/unlimited-pass-withdrawal-contracts";
import { ReservationWithdrawalContracts } from "../../reservation/backend/reservation-withdrawal-contracts";
import type { WithdrawableContractReader } from "../withdrawable-contract";

/**
 * How every product family that offers withdrawal reads its contracts, by
 * kind. A new family joins here and in `WithdrawableContractKind`.
 */
export class WithdrawableContractReaders extends Context.Service<
  WithdrawableContractReaders,
  {
    readonly get: (
      kind: WithdrawableContractKind
    ) => WithdrawableContractReader;
  }
>()("@deskohub/workspace-backend/withdrawal/WithdrawableContractReaders") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const readers = {
        reservation: yield* ReservationWithdrawalContracts,
        "entry-pack": yield* EntryPackWithdrawalContracts,
        "unlimited-pass": yield* UnlimitedPassWithdrawalContracts,
      } satisfies Record<WithdrawableContractKind, WithdrawableContractReader>;
      return { get: (kind) => readers[kind] };
    })
  );
}
