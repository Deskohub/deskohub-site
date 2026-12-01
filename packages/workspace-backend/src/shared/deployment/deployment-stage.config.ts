import { deploymentStageSchema } from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import { Config, Effect, Schema } from "effect";

/**
 * The stage this deployment serves: `WORKSPACE_DEPLOYMENT_STAGE` where the
 * host sets it, such as a Cloud Run revision, else Vercel's `VERCEL_ENV`. Any
 * other stage, such as the sandbox, fails.
 */
export const deploymentStageConfig = Effect.gen(function* () {
  const stage = yield* Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
    Config.withDefault("")
  );
  const vercelStage = yield* Config.String("VERCEL_ENV").pipe(
    Config.withDefault("")
  );
  return yield* Schema.decodeUnknownEffect(deploymentStageSchema)(
    stage || vercelStage
  );
});
