import {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  previewGenerationHeader,
  previewServices,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { previewCacheHeaders } from "@deskohub/workspace-cloud-run/preview-probe-response";
import { Effect, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { defineWorkspaceRoute } from "@/shared/backend/workspace-route";
import {
  currentPreviewFrontendRequest,
  readPreviewProbeAccess,
} from "@/shared/rpc/preview-frontend-request-scope.server";
import {
  failPreviewBackend,
  previewBackendTarget,
  previewTransport,
  withPreviewBackendDeadline,
  workspacePreviewBinding,
} from "@/shared/rpc/workspace-backend-preview.server";
import { authenticatedWorkspaceBackend } from "@/shared/rpc/workspace-rpc-client.server";

const noStore = { "cache-control": "no-store" };

const notFound = () => new Response(null, { status: 404, headers: noStore });

const unavailable = () => new Response(null, { status: 503, headers: noStore });

const scopedUnavailable = () =>
  new Response(null, { status: 503, headers: previewCacheHeaders });

const decodeProof = Schema.decodeUnknownEffect(
  Schema.Struct({
    commitSha: Schema.String,
    cloudRunRevision: Schema.String,
    generation: Schema.String,
    workerTag: Schema.String.check(Schema.isPattern(/^g-[0-9a-f]{16}$/)),
  })
);

const readPreviewBackend = Effect.gen(function* () {
  const preview = yield* workspacePreviewBinding;
  const { audience, authorization, invalidateAuthorization } =
    yield* authenticatedWorkspaceBackend;
  const { expectedResponseHeaders, requestHeaders, url } =
    yield* previewBackendTarget(audience, preview);
  const token = yield* authorization;
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const request = HttpClientRequest.get(`${url}/api/internal/backend-preview`, {
    headers: requestHeaders,
  }).pipe(HttpClientRequest.bearerToken(token));
  const upstream = yield* client.execute(request).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, {
      cache: "no-store",
      redirect: "manual",
    })
  );
  if (upstream.status === 401) {
    yield* invalidateAuthorization(token);
  }
  if (upstream.status !== 200) {
    return yield* failPreviewBackend({
      reason: "http-status",
      status: upstream.status,
    });
  }
  if (
    Object.entries(expectedResponseHeaders).some(
      ([name, expected]) => upstream.headers[name] !== expected
    )
  ) {
    return yield* failPreviewBackend({
      reason: "protocol",
      status: upstream.status,
    });
  }
  const proof = yield* upstream.json.pipe(Effect.flatMap(decodeProof));
  if (
    proof.commitSha !== preview.commitSha ||
    proof.generation !== preview.generation ||
    proof.cloudRunRevision !== `${previewServices.api}-${proof.workerTag}` ||
    proof.cloudRunRevision !== upstream.headers[cloudRunRevisionHeader]
  ) {
    return yield* failPreviewBackend({
      reason: "protocol",
      status: upstream.status,
    });
  }
  return Response.json(proof, {
    headers: {
      ...noStore,
      [backendRevisionHeader]: proof.commitSha,
      [cloudRunRevisionHeader]: proof.cloudRunRevision,
      [previewGenerationHeader]: proof.generation,
    },
  });
}).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer));

export const GET = defineWorkspaceRoute(
  {
    operation: "backendPreview",
    cancellation: "interrupt-on-disconnect",
    caller: "service",
    fallback: {
      failureCode: "backend_preview_unavailable",
      response: unavailable,
    },
  },
  Effect.fn("backendPreview.read")(function* (request: Request) {
    const scoped = currentPreviewFrontendRequest();
    const authorized =
      scoped?.record.probeAuthorized ?? (yield* readPreviewProbeAccess);
    if (!authorized(request)) return notFound();
    if (scoped !== undefined) {
      if (!scoped.isActive()) {
        return scopedUnavailable();
      }
      return yield* Effect.tryPromise({
        try: (_signal) => scoped.record.session.probe(request),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(scopedUnavailable));
    }
    const transport = yield* previewTransport.pipe(
      Effect.orElseSucceed(() => "unclassified-rpc")
    );
    if (transport === undefined) return notFound();
    if (transport !== "preview-rpc") return unavailable();
    return yield* withPreviewBackendDeadline(
      readPreviewBackend,
      "5 seconds"
    ).pipe(Effect.orElseSucceed(unavailable));
  })
);
