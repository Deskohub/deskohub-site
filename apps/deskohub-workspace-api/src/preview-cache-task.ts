import {
  authenticateGoogleInvoker,
  GoogleIdentityKeys,
} from "@deskohub/google-oidc";
import {
  isPreviewTaskRouted,
  previewTaskRoute,
} from "@deskohub/workspace-backend/shared/backend/queue/preview-task-delivery";
import {
  type PreviewCacheCallbackInput,
  previewCacheCallbackTarget,
} from "@deskohub/workspace-cloud-run/preview-cache-callback";
import { previewGenerationHeader } from "@deskohub/workspace-cloud-run/preview-generation";
import {
  isDirectPreviewResponse,
  previewCacheHeaders,
} from "@deskohub/workspace-cloud-run/preview-probe-response";
import { snapshotProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { CacheInvalidationRequest } from "@deskohub/workspace-rpc/cache-tags";
import { type Context, Effect, Option, Redacted, Schema } from "effect";

const topic = "workspace-cache-invalidation";

/**
 * Everything the cache task reaches outside its arguments. Each member is
 * called only with what the task verified at construction: `mintIdToken`
 * only with the approved frontend origin as its audience, `send` only with a
 * POST to that origin's cache invalidation route.
 */
export interface PreviewCacheTaskTransport {
  /** The Google signing keys incoming task tokens are verified against. */
  readonly keys: Context.Service.Shape<typeof GoogleIdentityKeys>;
  /** A Google ID token for this worker's identity, minted for `audience`. */
  readonly mintIdToken: (
    audience: string
  ) => Effect.Effect<Redacted.Redacted<string>, unknown>;
  /** Sends one request without retrying it. */
  readonly send: (request: Request) => Effect.Effect<Response, unknown>;
}

const decodeRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(CacheInvalidationRequest),
  { onExcessProperty: "error" }
);
const encodeRequest = Schema.encodeSync(CacheInvalidationRequest);

const emptyResponse = (status: number) =>
  new Response(null, {
    status,
    headers: previewCacheHeaders,
  });

/** Own copies of the input and transport, read once. */
const snapshot = (
  input: PreviewCacheCallbackInput,
  transport: PreviewCacheTaskTransport
) => {
  const { expected, deployment, env, databaseUrl } = input;
  const { id, origin } = deployment;
  const frozen = Object.freeze({
    expected: snapshotProofTarget(expected),
    deployment: Object.freeze({ id, origin }),
    env: Object.freeze({ ...env }),
    databaseUrl,
  });
  const { keys, mintIdToken, send } = transport;
  if (
    typeof keys !== "function" ||
    typeof mintIdToken !== "function" ||
    typeof send !== "function"
  ) {
    return undefined;
  }
  return { input: frozen, transport: { keys, mintIdToken, send } };
};

/**
 * Verifies once that this container is the PR's tagged tasks worker, and
 * keeps both the queue route its cache invalidations arrive on and the
 * approved frontend route they are forwarded to.
 */
const verify = (
  input: PreviewCacheCallbackInput,
  transport: PreviewCacheTaskTransport
) => {
  try {
    const taken = snapshot(input, transport);
    if (!taken) return undefined;
    const callback = previewCacheCallbackTarget(taken.input);
    const route = previewTaskRoute(taken.input, topic);
    if (!callback || !route || callback.generation !== route.generation) {
      return undefined;
    }
    return { callback, route, transport: taken.transport };
  } catch {
    return undefined;
  }
};

type Verified = NonNullable<ReturnType<typeof verify>>;

/** A failure that only names the step, never a token, claim or body. */
const failed = (stage: "mint" | "send" | "response", status?: number) =>
  Effect.logWarning("Preview cache callback failed").pipe(
    Effect.annotateLogs({
      event: "preview_cache_callback_failed",
      stage,
      ...(status === undefined ? {} : { status }),
    }),
    Effect.as(emptyResponse(500))
  );

const isBearer = Schema.is(
  Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._~+/-]+=*$/))
);

const deliver = Effect.fnUntraced(function* (
  request: Request,
  { callback, route, transport }: Verified
) {
  const auth = yield* authenticateGoogleInvoker(request, route.invoker).pipe(
    Effect.provideService(GoogleIdentityKeys, transport.keys),
    Effect.result
  );
  if (auth._tag === "Failure") {
    return emptyResponse(auth.failure.status);
  }

  const text = yield* Effect.tryPromise(() => request.text()).pipe(
    Effect.option
  );
  const body = Option.flatMap(text, decodeRequest);
  // A malformed task never becomes valid, so it is dropped, as in production.
  if (Option.isNone(body)) {
    return emptyResponse(204);
  }

  const token = yield* Effect.suspend(() =>
    transport.mintIdToken(callback.audience)
  ).pipe(Effect.option);
  if (Option.isNone(token) || !Redacted.isRedacted(token.value)) {
    return yield* failed("mint");
  }

  const bearer = Redacted.value(token.value);
  if (!isBearer(bearer)) return yield* failed("mint");

  const response = yield* Effect.suspend(() =>
    transport.send(
      new Request(callback.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
          [previewGenerationHeader]: callback.generation,
        },
        body: JSON.stringify(encodeRequest(body.value)),
        redirect: "error",
      })
    )
  ).pipe(Effect.option);
  if (Option.isNone(response) || !(response.value instanceof Response)) {
    return yield* failed("send");
  }
  if (!isDirectPreviewResponse(response.value, callback.url)) {
    return yield* failed("response");
  }
  const status = response.value.status;
  // A slow cancellation hook cannot hold up the retry response.
  void response.value.body?.cancel().catch(() => undefined);
  return status === 204
    ? emptyResponse(204)
    : yield* failed("response", status);
});

/**
 * Offline handler for one PR's tasks worker that forwards a cache
 * invalidation task to the PR's approved Vercel deployment. It verifies the
 * worker, the deployment and the queue route once, when built, from a
 * snapshot of `input` and `transport`; later changes to either never reach
 * it. Only a POST to the cache invalidation queue path from this PR's queue
 * naming this runtime's generation, signed by this PR's tasks invoker for the
 * tasks worker audience, with a valid `CacheInvalidationRequest` body, mints
 * one token and sends one callback.
 *
 * Responses: 503 when the worker did not verify or the request is not this
 * PR's cache invalidation task, before its body is read; the invoker's 401 or
 * 403; 204 for an undecodable body, without a callback; 204 when the frontend
 * answered exactly 204 without a redirect; otherwise 500, so Cloud Tasks
 * retries. Does not mount a route, retry, or read a destination from the
 * task.
 */
export const previewCacheTask = (
  input: PreviewCacheCallbackInput,
  transport: PreviewCacheTaskTransport
): ((request: Request) => Effect.Effect<Response>) => {
  const verified = verify(input, transport);
  return (request) =>
    Effect.suspend(() =>
      verified && isPreviewTaskRouted(request, verified.route)
        ? deliver(request, verified)
        : Effect.succeed(emptyResponse(503))
    ).pipe(
      Effect.catchCause(() =>
        Effect.logError("Preview cache task failed").pipe(
          Effect.annotateLogs({ event: "preview_cache_task_failed" }),
          Effect.as(emptyResponse(500))
        )
      )
    );
};
