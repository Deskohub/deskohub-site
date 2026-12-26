import { Config, Effect } from "effect";

/**
 * Whether this process serves production, which fails a slow provider request
 * fast while every other deployment waits longer. The stage is
 * `WORKSPACE_DEPLOYMENT_STAGE` where the host sets it, such as a Cloud Run
 * revision, else Vercel's `VERCEL_ENV`.
 */
export const servesProduction = Config.all({
  hostStage: Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
    Config.withDefault("")
  ),
  vercelStage: Config.String("VERCEL_ENV").pipe(Config.withDefault("")),
}).pipe(
  Config.map(
    ({ hostStage, vercelStage }) => (hostStage || vercelStage) === "production"
  ),
  Effect.orDie
);
