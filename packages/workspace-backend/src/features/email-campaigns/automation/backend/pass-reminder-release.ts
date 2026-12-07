import { catchRecoverableCause } from "@deskohub/workspace-backend/shared/recoverable-cause";
import { Effect, Layer, Option } from "effect";
import { ReleaseGateUnavailableError } from "../../../feature-flags/backend/release-gate";
import { StandaloneFeatureFlagSourcesLayer } from "../../../feature-flags/backend/standalone-feature-flag-sources";
import { WorkspaceFeatureFlagService } from "../../../feature-flags/backend/workspace-feature-flag.service";
import { CoworkPassesReleaseGate } from "../../../passes/backend/cowork-passes-release-gate";

/**
 * An unattended run has no consented visitor identity. Send a reminder only
 * once the pass itself is available to every holder who receives the link.
 */
export const CoworkPassesReleaseGateForReminders = Layer.unwrap(
  Effect.map(WorkspaceFeatureFlagService, (flags) => {
    const unavailable = () =>
      new ReleaseGateUnavailableError({
        flags: [CoworkPassesReleaseGate.flag],
        message: "Pass reminder release gate unavailable.",
      });
    const decision = flags
      .constantValue(CoworkPassesReleaseGate.flag, {
        requireLiveDefinition: true,
      })
      .pipe(
        Effect.match({
          onSuccess: (value) =>
            Option.some(Option.getOrElse(value, () => false)),
          onFailure: () => Option.none<boolean>(),
        }),
        catchRecoverableCause(() => Effect.succeed(Option.none<boolean>())),
        Effect.flatMap(
          Option.match({
            onSome: Effect.succeed,
            onNone: () => Effect.fail(unavailable()),
          })
        )
      );
    return CoworkPassesReleaseGate.fromEvaluation(
      decision.pipe(
        Effect.catchTag("ReleaseGateUnavailableError", ({ message }) =>
          Effect.logWarning(message).pipe(Effect.as(false))
        )
      ),
      decision
    );
  })
).pipe(
  Layer.provide(WorkspaceFeatureFlagService.Default),
  Layer.provide(StandaloneFeatureFlagSourcesLayer)
);
