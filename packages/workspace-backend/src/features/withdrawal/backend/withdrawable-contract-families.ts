import type { WithdrawableContractKind } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import { Context, Effect, Layer } from "effect";
import { EntryPackWithdrawals } from "../../passes/backend/entry-pack-withdrawals";
import { UnlimitedPassWithdrawals } from "../../passes/backend/unlimited-pass-withdrawals";
import { ReservationWithdrawals } from "../../reservation/backend/reservation-withdrawals";
import type { WithdrawableContractFamily } from "../withdrawable-contract";

/**
 * Every product family that offers withdrawal, by kind: the one place a new
 * family is registered. A family implements `WithdrawableContractFamily`
 * beside its own products and joins here and in `WithdrawableContractKind`.
 */
export class WithdrawableContractFamilies extends Context.Service<
  WithdrawableContractFamilies,
  {
    readonly get: (
      kind: WithdrawableContractKind
    ) => WithdrawableContractFamily;
  }
>()("@deskohub-workspace/withdrawal/WithdrawableContractFamilies") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const families = {
        reservation: yield* ReservationWithdrawals,
        "entry-pack": yield* EntryPackWithdrawals,
        "unlimited-pass": yield* UnlimitedPassWithdrawals,
      } satisfies Record<WithdrawableContractKind, WithdrawableContractFamily>;
      return { get: (kind) => families[kind] };
    })
  );
}
