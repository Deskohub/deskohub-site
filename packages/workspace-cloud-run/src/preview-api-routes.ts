import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import {
  type PreviewEnvironmentProofInput,
  verifyPreviewEnvironmentProof,
} from "./preview-environment-proof";
import {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  previewGenerationHeader,
  previewProbePath,
  previewRpcPath,
} from "./preview-generation";

export type PreviewApiRouteInput = Omit<PreviewEnvironmentProofInput, "role">;

const privateNoStore = { "cache-control": "private, no-store" } as const;

const unavailable = HttpServerResponse.empty({
  status: 503,
  headers: privateNoStore,
});

/** The API's verified proof, copied so later input changes cannot reach it. */
const verifiedApiProof = (input: PreviewApiRouteInput) => {
  const verified = verifyPreviewEnvironmentProof({
    expected: input.expected,
    env: input.env,
    databaseUrl: input.databaseUrl,
    role: "api",
  });
  if (!verified) return undefined;
  return Object.freeze({
    commitSha: verified.commitSha,
    generation: verified.generation,
    cloudRunRevision: verified.cloudRunRevision,
    workerTag: verified.workerTag,
  });
};

type ApiProof = NonNullable<ReturnType<typeof verifiedApiProof>>;

const identityHeaders = (proof: ApiProof) => ({
  ...privateNoStore,
  [backendRevisionHeader]: proof.commitSha,
  [cloudRunRevisionHeader]: proof.cloudRunRevision,
  [previewGenerationHeader]: proof.generation,
});

const unavailableProbe = HttpRouter.add("GET", previewProbePath, unavailable);

const probe = (proof: ApiProof) => {
  const answer = HttpServerResponse.jsonUnsafe(proof, {
    headers: identityHeaders(proof),
  });
  return HttpRouter.add("GET", previewProbePath, (request) =>
    Effect.succeed(
      // HttpRouter also dispatches HEAD to GET handlers.
      request.method === "GET" &&
        request.headers[previewGenerationHeader] === proof.generation
        ? answer
        : unavailable
    )
  );
};

/**
 * The backend preview probe a PR's preview API answers. The layer verifies
 * the API's container environment once, when it builds, and keeps a copy of
 * the proof. A request that names the proof's generation gets the proof and
 * its revision headers; any other request, or any request to an API whose
 * environment does not prove the expected target, gets an empty 503.
 */
export const previewProbeRoute = (input: PreviewApiRouteInput) =>
  Layer.unwrap(
    Effect.sync(() => {
      const proof = verifiedApiProof(input);
      return proof ? probe(proof) : unavailableProbe;
    })
  );

/**
 * The probe and the preview RPC endpoint a PR's preview API serves, both
 * bound to one proof verified when the layer builds. An API whose environment
 * does not prove the expected target never builds `apiRoutes` and answers
 * both endpoints with an empty 503. Otherwise only a POST that names the
 * proof's generation reaches the RPC handler, and every reply it gives
 * carries the proof's revision headers and stays private and uncached.
 */
export const previewApiRoutes = <E, R>(
  input: PreviewApiRouteInput,
  apiRoutes: (path: typeof previewRpcPath) => Layer.Layer<never, E, R>
) =>
  Layer.unwrap(
    Effect.sync((): Layer.Layer<never, E, R | HttpRouter.HttpRouter> => {
      const proof = verifiedApiProof(input);
      if (!proof) {
        return Layer.merge(
          unavailableProbe,
          HttpRouter.add("POST", previewRpcPath, unavailable)
        );
      }
      const stampIdentity = HttpServerResponse.setHeaders(
        identityHeaders(proof)
      );
      const requireGeneration = HttpRouter.middleware((dispatch) =>
        Effect.flatMap(
          HttpServerRequest.HttpServerRequest,
          ({ method, headers, url }) =>
            method === "POST" &&
            url === previewRpcPath &&
            headers[previewGenerationHeader] === proof.generation
              ? Effect.map(dispatch, stampIdentity)
              : Effect.succeed(unavailable)
        )
      ).layer;
      return Layer.merge(
        probe(proof),
        apiRoutes(previewRpcPath).pipe(Layer.provide(requireGeneration))
      );
    })
  );
