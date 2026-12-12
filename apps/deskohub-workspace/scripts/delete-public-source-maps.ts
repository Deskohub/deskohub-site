import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Data, Effect } from "effect";
import { runStandaloneWorkspaceEffect } from "@/shared/backend/standalone-workspace-effect";
import { selectDeploymentStageSetting } from "@/shared/deployment/deployment-stage-setting.js";

export class SourceMapCleanupFailed extends Data.TaggedError(
  "SourceMapCleanupFailed"
)<{
  readonly message: string;
  readonly cause: unknown;
}> {}

/** Remove public maps only. Server maps stay available for diagnostics. */
export const deletePublicSourceMaps = (distDir: string) =>
  Effect.tryPromise({
    try: async () => {
      const staticDir = join(distDir, "static");
      const maps = await Array.fromAsync(
        new Bun.Glob("**/*.map").scan({ cwd: staticDir, onlyFiles: true })
      );
      // Vercel links or copies assets during the Next build. Unlinking the
      // original leaves the packaged file intact. Local builds omit output/.
      const packaged = await Array.fromAsync(
        new Bun.Glob("output/static/_next/static/**/*.map").scan({
          cwd: distDir,
          onlyFiles: true,
        })
      );
      await Promise.all([
        ...maps.map((map) => rm(join(staticDir, map))),
        ...packaged.map((map) => rm(join(distDir, map))),
      ]);
      return maps.length + packaged.length;
    },
    catch: (cause) =>
      new SourceMapCleanupFailed({
        message: "The public source maps could not be deleted",
        cause,
      }),
  });

// PostHog only deletes the maps it processes. Sweep the final static tree
// after Next generation, before Vercel validates its immutable asset manifest.
if (
  import.meta.main &&
  selectDeploymentStageSetting({
    WORKSPACE_DEPLOYMENT_STAGE: process.env.WORKSPACE_DEPLOYMENT_STAGE,
    VERCEL_ENV: process.env.VERCEL_ENV,
  }) === "production"
) {
  const count = await deletePublicSourceMaps(
    join(import.meta.dir, "..", ".next")
  ).pipe(runStandaloneWorkspaceEffect("source-maps.cleanup"));
  process.stdout.write(
    `Removed ${count} remaining public source maps after generation.\n`
  );
}
