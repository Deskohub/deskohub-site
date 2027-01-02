import { rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { bundleBackend } from "@deskohub/workspace-backend/bundle-backend";
import {
  holdsInProcessBackend,
  inProcessBackendBundle,
} from "@/shared/rpc/in-process-backend-build.js";

/**
 * Writes the backend a preview serves itself to where the built website in
 * `appDirectory` loads it, as a bundle apart from the website's own: compiled
 * by Turbopack beside the website, it takes the build past the memory of
 * Vercel's build machine. Every other build gets none, and loses one an
 * earlier build left.
 */
export const buildInProcessBackend = async (
  appDirectory: string,
  environment: Parameters<typeof holdsInProcessBackend>[0]
) => {
  const bundle = join(appDirectory, inProcessBackendBundle);
  await rm(bundle, { force: true });
  if (!holdsInProcessBackend(environment)) return;
  await bundleBackend({
    entrypoint: Bun.resolveSync(
      "@deskohub/workspace-backend/in-process-backend",
      import.meta.dir
    ),
    outdir: dirname(bundle),
    name: basename(bundle),
  });
};

if (import.meta.main) {
  await buildInProcessBackend(resolve(import.meta.dir, ".."), {
    VERCEL_ENV: process.env.VERCEL_ENV,
    WORKSPACE_DEPLOYMENT_STAGE: process.env.WORKSPACE_DEPLOYMENT_STAGE,
  });
}
