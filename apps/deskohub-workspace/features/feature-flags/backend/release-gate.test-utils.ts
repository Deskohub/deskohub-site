import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Effect, Layer, Option } from "effect";
import type { GlobalRelease } from "./global-release";
import {
  ReleaseGate,
  type ReleaseGateClass,
  type ReleaseGateUnavailableError,
} from "./release-gate";
import type {
  IWorkspaceFeatureFlagService,
  WorkspaceFeatureFlagService,
} from "./workspace-feature-flag.service";
import { WorkspaceFeatureFlagServiceMock } from "./workspace-feature-flag.service.mock";

/** A gate over `webmcp_site_tools` for testing the gate machinery. */
export class TestReleaseGate extends ReleaseGate<TestReleaseGate>()(
  "@deskohub-workspace/feature-flags/TestReleaseGate",
  "webmcp_site_tools"
) {}

/** `gate` whose `Live` decides it over `featureFlags`. */
export const releaseGateOverFlags = <Self>(
  gate: ReleaseGateClass<Self> & {
    readonly Default: Layer.Layer<Self, never, WorkspaceFeatureFlagService>;
  },
  featureFlags: Layer.Layer<WorkspaceFeatureFlagService>
): ReleaseGateClass<Self> => ({
  flag: gate.flag,
  isOpen: gate.isOpen,
  decision: gate.decision,
  fromDecision: gate.fromDecision,
  fromEvaluation: gate.fromEvaluation,
  Live: gate.Default.pipe(Layer.provide(featureFlags)),
});

/**
 * `TestReleaseGate` whose `Live` evaluates the flag with `isEnabled`, and
 * with `decision` for output that can be stored (`isEnabled` by default).
 */
export const testReleaseGateEvaluating = (
  isEnabled: IWorkspaceFeatureFlagService["isEnabled"],
  decision: IWorkspaceFeatureFlagService["decision"] = isEnabled
): ReleaseGateClass<TestReleaseGate> =>
  releaseGateOverFlags(
    TestReleaseGate,
    WorkspaceFeatureFlagServiceMock({ isEnabled, decision })
  );

type FlagLookup = readonly [
  "isEnabled" | "decision" | "constantValue",
  PostHogFeatureFlagKey,
];

/**
 * Decides a feature's gate and its release for every visitor against
 * PostHog that opens only `flag`, recording each flag the gate looks up, so
 * a test proves which flag a production gate reads.
 */
export const decideReleaseGateOnlyFor = async <Self>(
  gate: {
    readonly isOpen: Effect.Effect<boolean, never, Self>;
    readonly decision: Effect.Effect<
      boolean,
      ReleaseGateUnavailableError,
      Self
    >;
    readonly Default: Layer.Layer<Self, never, WorkspaceFeatureFlagService>;
    readonly release: Effect.Effect<
      GlobalRelease,
      ReleaseGateUnavailableError,
      WorkspaceFeatureFlagService
    >;
  },
  flag: PostHogFeatureFlagKey
) => {
  const lookups: FlagLookup[] = [];
  const featureFlags = WorkspaceFeatureFlagServiceMock({
    isEnabled: (key) =>
      Effect.sync(() => {
        lookups.push(["isEnabled", key]);
        return key === flag;
      }),
    decision: (key) =>
      Effect.sync(() => {
        lookups.push(["decision", key]);
        return key === flag;
      }),
    constantValue: (key) =>
      Effect.sync(() => {
        lookups.push(["constantValue", key]);
        return Option.some(key === flag);
      }),
  });
  const [isOpen, decision, release] = await Effect.runPromise(
    Effect.all([
      gate.isOpen.pipe(Effect.provide(gate.Default)),
      gate.decision.pipe(Effect.provide(gate.Default)),
      gate.release,
    ]).pipe(Effect.provide(featureFlags))
  );
  return { isOpen, decision, release, lookups };
};
