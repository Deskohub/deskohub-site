import "server-only";

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { inProcessBackendBundle } from "./in-process-backend-build.js";

type InProcessBackend =
  typeof import("@deskohub/workspace-backend/in-process-backend");

/**
 * Loads the backend for the website to serve itself. `next dev` and tests
 * compile its source, so edits reload. A built preview loads the bundle
 * `in-process-backend:build` wrote, which Turbopack must neither compile nor
 * trace: `next.config.mjs` ships it with every function instead. Keep both
 * branches explicit, because a build drops only the one it can't reach.
 */
export const loadInProcessBackend = async (): Promise<InProcessBackend> => {
  if (process.env.NODE_ENV === "production") {
    const bundle = pathToFileURL(
      join(/* turbopackIgnore: true */ process.cwd(), inProcessBackendBundle)
    );
    return await import(/* turbopackIgnore: true */ bundle.href);
  } else {
    return await import("@deskohub/workspace-backend/in-process-backend");
  }
};
