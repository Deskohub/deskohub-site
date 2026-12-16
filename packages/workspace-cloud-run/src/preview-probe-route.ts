import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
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
} from "./preview-generation";

const privateNoStore = { "cache-control": "private, no-store" } as const;

const unavailable = HttpServerResponse.empty({
  status: 503,
  headers: privateNoStore,
});

/**
 * The backend preview probe a PR's preview API answers. The layer verifies
 * the API's container environment once, when it builds, and keeps a copy of
 * the proof. A request that names the proof's generation gets the proof and
 * its revision headers; any other request, or any request to an API whose
 * environment does not prove the expected target, gets an empty 503.
 */
export const previewProbeRoute = (
  input: Omit<PreviewEnvironmentProofInput, "role">
) =>
  Layer.unwrap(
    Effect.sync(() => {
      const verified = verifyPreviewEnvironmentProof({
        expected: input.expected,
        env: input.env,
        databaseUrl: input.databaseUrl,
        role: "api",
      });
      if (!verified) {
        return HttpRouter.add("GET", previewProbePath, unavailable);
      }
      const proof = Object.freeze({
        commitSha: verified.commitSha,
        generation: verified.generation,
        cloudRunRevision: verified.cloudRunRevision,
        workerTag: verified.workerTag,
      });
      const answer = HttpServerResponse.jsonUnsafe(proof, {
        headers: {
          ...privateNoStore,
          [backendRevisionHeader]: proof.commitSha,
          [cloudRunRevisionHeader]: proof.cloudRunRevision,
          [previewGenerationHeader]: proof.generation,
        },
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
    })
  );
