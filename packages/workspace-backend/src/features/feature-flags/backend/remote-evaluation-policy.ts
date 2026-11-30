import {
  byStage,
  type DeploymentEnvironment,
  deploymentStageSchema,
} from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import { Config, Effect, Option, Schema } from "effect";

/**
 * Whether this deployment may ask PostHog to evaluate feature flags over the
 * network. Under `disabled`, a flag that is neither constant nor overridden
 * stays closed and nothing calls PostHog's `/flags` endpoint.
 */
export type RemoteEvaluationPolicy = "allowed" | "disabled";

/**
 * Only the production deployment evaluates remotely. Previews, E2E runs,
 * local development and tests share production's PostHog project and flag
 * request quota, so they read flags from overrides and constant definitions
 * only. A missing stage counts as non-production.
 */
export const remoteEvaluationPolicyFor = (
  deploymentEnvironment: DeploymentEnvironment | undefined
): RemoteEvaluationPolicy =>
  deploymentEnvironment === undefined
    ? "disabled"
    : byStage(deploymentEnvironment, {
        production: "allowed",
        otherwise: "disabled",
      });

/**
 * The policy for this deployment's `VERCEL_ENV`. A missing, empty or
 * unknown stage counts as non-production.
 */
export const remoteEvaluationPolicy: Effect.Effect<RemoteEvaluationPolicy> =
  Config.option(Config.String("VERCEL_ENV")).pipe(
    Effect.map((stage) =>
      remoteEvaluationPolicyFor(
        Option.getOrUndefined(
          Option.flatMap(
            stage,
            Schema.decodeUnknownOption(deploymentStageSchema)
          )
        )
      )
    ),
    // An unreadable environment is no production deployment.
    Effect.orElseSucceed((): RemoteEvaluationPolicy => "disabled")
  );
