import { Effect, Layer, Match, Option } from "effect";
import { anonymousVisitor } from "../../shared/backend/analytics/visitor-identity";
import {
  CurrentFeatureFlagAccount,
  CurrentVisitorIdentity,
  CurrentWorkspaceRequestHeaders,
} from "../../shared/backend/workspace-request-context";
import { requireAccountFeature } from "../account/backend/account-feature-withheld";
import { onPaymentHost } from "../checkout/checkout-payment-lookup";
import { StandaloneFeatureFlagSourcesLayer } from "../feature-flags/backend/standalone-feature-flag-sources";
import {
  CoworkPassesReleaseGate,
  CoworkPassesReleaseGateForRun,
} from "../passes/backend/cowork-passes-release-gate";
import { WithdrawalReleaseGate } from "./backend/withdrawal-release-gate";
import { WithdrawalReleaseGateForRun } from "./backend/withdrawal-release-gate-run";
import type { WithdrawableContractRef } from "./withdrawable-contract";

const requiresPassRelease = Match.type<WithdrawableContractRef["kind"]>().pipe(
  Match.when("reservation", () => false),
  Match.when("entry-pack", () => true),
  Match.when("unlimited-pass", () => true),
  Match.exhaustive
);

const installedWithdrawalGates = Layer.mergeAll(
  WithdrawalReleaseGateForRun,
  CoworkPassesReleaseGateForRun
).pipe(Layer.provide(StandaloneFeatureFlagSourcesLayer));

const released = Effect.fnUntraced(function* (
  contract: WithdrawableContractRef
) {
  yield* requireAccountFeature("withdrawal", WithdrawalReleaseGate.isOpen);
  if (requiresPassRelease(contract.kind)) {
    yield* requireAccountFeature("withdrawal", CoworkPassesReleaseGate.isOpen);
  }
}, Effect.provide(installedWithdrawalGates));

/**
 * Quote and record use the same host checks. Only a verified preview API can
 * settle here. Each installed host reads its own release settings, even if a
 * different preview or the ordinary process already evaluated these flags.
 */
export const onWithdrawalHost = <A, E, R>(
  contract: WithdrawableContractRef,
  run: (host: "ordinary" | "installed") => Effect.Effect<A, E, R>
) =>
  onPaymentHost((host) => {
    if (host === "ordinary") return run(host);
    return released(contract).pipe(
      Effect.andThen(() => run(host)),
      Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
      Effect.provideService(
        CurrentVisitorIdentity,
        Option.some(anonymousVisitor)
      ),
      Effect.provideService(CurrentFeatureFlagAccount, undefined)
    );
  });
