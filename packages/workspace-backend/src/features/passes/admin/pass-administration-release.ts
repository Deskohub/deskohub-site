import { Effect, Layer } from "effect";
import { previewHostConfiguration } from "../../../shared/preview-host-configuration";
import { StandaloneFeatureFlagSourcesLayer } from "../../feature-flags/backend/standalone-feature-flag-sources";
import {
  CoworkPassesReleaseGate,
  CoworkPassesReleaseGateForRun,
} from "../backend/cowork-passes-release-gate";

/** Whether pass administration is open, decided from this host's own flags. */
export const passRelease = CoworkPassesReleaseGateForRun.pipe(
  Layer.provide(StandaloneFeatureFlagSourcesLayer)
);

/**
 * A paired API owns the visibility of both the pass pages and their bookings.
 * An ordinary website still supplies its own release decision.
 */
export const installedPassViewsOpen = Effect.fnUntraced(function* (
  release: Layer.Layer<CoworkPassesReleaseGate>
) {
  if (!previewHostConfiguration(yield* Effect.context<never>()))
    return undefined;
  return yield* CoworkPassesReleaseGate.isOpen.pipe(Effect.provide(release));
});
