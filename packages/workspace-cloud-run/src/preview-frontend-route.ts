import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import type { PreviewEnvironmentProof } from "./preview-environment-proof";
import {
  bindPreviewProbe,
  type PreviewProbeTransport,
  PreviewProbeTransportService,
} from "./preview-probe-exchange";
import {
  previewCacheHeaders,
  previewProofBody,
  previewProofHeaders,
} from "./preview-probe-response";

const unavailable = () =>
  new Response(null, { status: 503, headers: previewCacheHeaders });

const proofResponse = (proof: PreviewEnvironmentProof) => {
  const body = JSON.stringify(previewProofBody(proof));
  return new Response(body, {
    status: 200,
    headers: {
      ...previewProofHeaders(proof),
      "content-type": "application/json",
      "content-length": String(new TextEncoder().encode(body).byteLength),
    },
  });
};

/**
 * Bind the trusted target once at startup. Each exact GET needs a fresh
 * verified exchange. Browser headers never enter the transport, which owns
 * authentication. A rejected request or failed exchange gets an empty 503.
 */
export const previewFrontendRoute = (
  input: Parameters<typeof bindPreviewProbe>[0],
  send: PreviewProbeTransport
): ((request: Request) => Promise<Response>) => {
  const binding = Predicate.isFunction(send)
    ? bindPreviewProbe(input)
    : undefined;
  return async (request) => {
    try {
      if (
        !binding ||
        !(request instanceof Request) ||
        request.method !== "GET" ||
        request.url !== binding.url
      )
        return unavailable();
      const proof = await Effect.runPromise(
        binding.exchange.pipe(
          Effect.provideService(PreviewProbeTransportService, send),
          Effect.option
        ),
        { signal: request.signal }
      );
      return Option.match(proof, {
        onNone: unavailable,
        onSome: proofResponse,
      });
    } catch {
      return unavailable();
    }
  };
};
