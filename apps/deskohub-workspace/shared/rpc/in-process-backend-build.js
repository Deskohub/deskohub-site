/**
 * Whether a build may hold a backend for the website to serve itself: only a
 * preview or development one, by every stage it names. Plain JavaScript, so
 * `next.config.mjs` and `in-process-backend:build` decide it the same way.
 *
 * @param {{
 *   readonly VERCEL_ENV?: string | undefined;
 *   readonly WORKSPACE_DEPLOYMENT_STAGE?: string | undefined;
 * }} environment
 */
export const holdsInProcessBackend = ({
  VERCEL_ENV,
  WORKSPACE_DEPLOYMENT_STAGE,
}) => {
  const stages = [VERCEL_ENV, WORKSPACE_DEPLOYMENT_STAGE].filter(Boolean);
  return (
    stages.length > 0 &&
    stages.every((stage) => stage === "development" || stage === "preview")
  );
};

/** The bundle `in-process-backend:build` writes, from the app's directory. */
export const inProcessBackendBundle =
  "shared/rpc/generated/in-process-backend.mjs";
