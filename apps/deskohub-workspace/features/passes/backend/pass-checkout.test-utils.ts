import { Effect, Layer } from "effect";
import { WorkspaceFeatureFlagService } from "@/features/feature-flags/backend/workspace-feature-flag.service";
import { CoworkPassesReleaseGate } from "./cowork-passes-release-gate";
import { PassCheckoutPaymentLive } from "./pass-checkout-runtime.server";

/**
 * Pass checkout's services for a test: the release gate and the flags
 * answering `open`, with this deployment's payment services.
 */
export const passCheckoutTestServices = (
  open: Effect.Effect<boolean> = Effect.succeed(true)
) =>
  Layer.mergeAll(
    Layer.mock(WorkspaceFeatureFlagService, { isEnabled: () => open }),
    Layer.succeed(CoworkPassesReleaseGate, { isOpen: open, decision: open }),
    PassCheckoutPaymentLive
  );
