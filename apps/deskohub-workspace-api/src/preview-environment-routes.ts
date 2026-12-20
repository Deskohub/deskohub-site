import { previewApiRoutes } from "@deskohub/workspace-cloud-run/preview-api-routes";
import {
  type PreviewEnvironmentProofInput,
  verifyPreviewRuntime,
} from "@deskohub/workspace-cloud-run/preview-environment-proof";
import {
  previewProbePath,
  previewRpcPath,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { previewCacheHeaders } from "@deskohub/workspace-cloud-run/preview-probe-response";
import { snapshotProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { HttpRouter, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";

const unavailable = HttpServerResponse.empty({
  status: 503,
  headers: previewCacheHeaders,
});

const healthy = HttpServerResponse.text("ok", { headers: previewCacheHeaders });

export const previewHealthRoutes = (verified: boolean) =>
  Layer.merge(
    HttpRouter.add("GET", "/healthz", verified ? healthy : unavailable),
    HttpRouter.add("GET", "/health", verified ? healthy : unavailable)
  );

/** The preview API's own paths, refused on a worker or an unproven runtime. */
const unavailablePreviewApi = Layer.merge(
  HttpRouter.add("*", previewProbePath, unavailable),
  HttpRouter.add("*", previewRpcPath, unavailable)
);

/**
 * Own frozen copies of the input's fields, each read once. Spreading `env`
 * keeps only its own enumerable fields, so an inherited binding stays absent.
 */
const snapshot = (input: PreviewEnvironmentProofInput) => {
  try {
    const { expected, role, env, databaseUrl } = input;
    return Object.freeze({
      expected: snapshotProofTarget(expected),
      role,
      env: Object.freeze({ ...env }),
      databaseUrl,
    });
  } catch {
    return undefined;
  }
};

/**
 * The router one runtime of a PR's preview environment serves. It snapshots
 * `input` and verifies it once, when called, against the independently
 * expected target; later changes to `input` never reach it, and it reads
 * nothing from the process, the request or the runtime to choose a target.
 *
 * - A correctly bound API, tasks worker or scheduler worker answers
 *   `GET /healthz` and `GET /health`. Anything else answers both with an
 *   empty private 503, with no fallback to another mode.
 * - The verified API serves the backend preview probe and the preview RPC
 *   endpoint through `previewApiRoutes`, on the same frozen input, so a
 *   request for another generation is refused before dispatch.
 * - A worker or an unproven runtime answers the probe and preview RPC paths
 *   with an empty private 503 and never builds `apiRoutes`.
 *
 * Every other path, including `/rpc` and the production, development, task
 * and cron endpoints, is not served.
 */
export const previewEnvironmentRoutes = <E, R>(
  input: PreviewEnvironmentProofInput,
  apiRoutes: (path: typeof previewRpcPath) => Layer.Layer<never, E, R>
): Layer.Layer<never, E, R | HttpRouter.HttpRouter> => {
  const frozen = snapshot(input);
  const verified = frozen && verifyPreviewRuntime(frozen);
  if (!frozen || !verified) {
    return Layer.merge(previewHealthRoutes(false), unavailablePreviewApi);
  }
  if (frozen.role !== "api") {
    return Layer.merge(previewHealthRoutes(true), unavailablePreviewApi);
  }
  const { expected, env, databaseUrl } = frozen;
  return Layer.merge(
    previewHealthRoutes(true),
    previewApiRoutes({ expected, env, databaseUrl }, apiRoutes)
  );
};
