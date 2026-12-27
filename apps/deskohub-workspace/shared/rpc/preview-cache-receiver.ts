import {
  authenticateGoogleInvoker,
  GoogleIdentityKeys,
  type GoogleInvoker,
} from "@deskohub/google-oidc";
import {
  cacheInvalidationPath,
  type PreviewCacheCallbackInput,
  previewCacheInvalidator,
} from "@deskohub/workspace-cloud-run/preview-cache-callback";
import { previewGenerationHeader } from "@deskohub/workspace-cloud-run/preview-generation";
import { previewCacheHeaders } from "@deskohub/workspace-cloud-run/preview-probe-response";
import {
  CacheInvalidationRequest,
  type WorkspaceCacheTag,
} from "@deskohub/workspace-rpc/cache-tags";
import { Data, Effect, Option, Predicate, Schema } from "effect";

/** The keys that verify Google OIDC tokens, as `GoogleIdentityKeys` holds them. */
export type GoogleIdentityKeySet = ReturnType<
  (typeof GoogleIdentityKeys)["defaultValue"]
>;

export interface PreviewCacheReceiverDependencies {
  /**
   * Verifies the worker's Google token. Required: the receiver never falls
   * back to fetching Google's published keys itself.
   */
  readonly googleIdentityKeys: GoogleIdentityKeySet;
  /** Expires every entry under one cache tag, such as `revalidateTag`. */
  readonly expireTag: (tag: WorkspaceCacheTag) => void | PromiseLike<void>;
  /** Revalidates one site-relative path, such as `revalidatePath`. */
  readonly expirePath: (path: string) => void | PromiseLike<void>;
}

/**
 * Why a request expired nothing. 503 marks a mismatch or failure the worker
 * retries; every other status rejects the request itself.
 */
class PreviewCacheRefusal extends Data.TaggedError("PreviewCacheRefusal")<{
  readonly status: 400 | 401 | 403 | 405 | 415 | 503;
}> {}

const refuse = (status: PreviewCacheRefusal["status"]) =>
  new PreviewCacheRefusal({ status });

const refusalHeaders = new Map<number, Readonly<Record<string, string>>>([
  [401, { "www-authenticate": "Bearer" }],
  [405, { allow: "POST" }],
]);

const emptyResponse = (status: 204 | PreviewCacheRefusal["status"]) => {
  const headers = new Headers(previewCacheHeaders);
  for (const [name, value] of Object.entries(
    refusalHeaders.get(status) ?? {}
  )) {
    headers.set(name, value);
  }
  return new Response(null, { status, headers });
};

const jsonContentType =
  /^application\/json[ \t]*(?:;[ \t]*charset=utf-8[ \t]*)?$/i;

const decodePayload = Schema.decodeUnknownOption(CacheInvalidationRequest, {
  onExcessProperty: "error",
});

interface ReceiverBinding {
  readonly url: string;
  readonly invoker: GoogleInvoker;
  readonly generation: string;
  readonly googleIdentityKeys: GoogleIdentityKeySet;
  readonly expireTag: PreviewCacheReceiverDependencies["expireTag"];
  readonly expirePath: PreviewCacheReceiverDependencies["expirePath"];
}

/** Reads every input once; any malformed input or mismatch binds nothing. */
const bindReceiver = (
  input: PreviewCacheCallbackInput,
  dependencies: PreviewCacheReceiverDependencies
): ReceiverBinding | undefined => {
  try {
    const { googleIdentityKeys, expireTag, expirePath } = dependencies;
    if (
      !Predicate.isFunction(googleIdentityKeys) ||
      !Predicate.isFunction(expireTag) ||
      !Predicate.isFunction(expirePath)
    ) {
      return undefined;
    }
    const invalidator = previewCacheInvalidator(input);
    if (!invalidator) return undefined;
    const { email, audience, generation } = invalidator;
    return {
      url: `${audience}${cacheInvalidationPath}`,
      invoker: Object.freeze({ email, audience }),
      generation,
      googleIdentityKeys,
      expireTag,
      expirePath,
    };
  } catch {
    return undefined;
  }
};

const expire = <A>(
  isActive: () => boolean,
  expireOne: (value: A) => void | PromiseLike<void>,
  value: A
) =>
  Effect.tryPromise({
    try: async () => {
      if (!isActive()) throw refuse(503);
      await expireOne(value);
    },
    catch: () => refuse(503),
  });

const receive = Effect.fn("cache.receivePreviewInvalidation")(function* (
  binding: ReceiverBinding,
  request: Request,
  isActive: () => boolean
) {
  if (!(request instanceof Request) || request.url !== binding.url) {
    return yield* refuse(503);
  }
  if (request.method !== "POST") return yield* refuse(405);

  // Authenticate before any other header or the body is trusted.
  yield* authenticateGoogleInvoker(request, binding.invoker).pipe(
    Effect.provideService(GoogleIdentityKeys, binding.googleIdentityKeys),
    Effect.catchTag("GoogleInvokerRejection", ({ status }) => refuse(status))
  );

  // `Headers` joins repeated values, so a repeated header never matches.
  if (request.headers.get(previewGenerationHeader) !== binding.generation) {
    return yield* refuse(503);
  }
  if (!jsonContentType.test(request.headers.get("content-type") ?? "")) {
    return yield* refuse(415);
  }

  const text = yield* Effect.tryPromise({
    try: () => request.text(),
    catch: () => refuse(400),
  });
  const json = yield* Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: () => refuse(400),
  });
  const payload = decodePayload(json);
  if (Option.isNone(payload)) return yield* refuse(400);

  for (const tag of payload.value.tags ?? []) {
    yield* expire(isActive, binding.expireTag, tag);
  }
  for (const path of payload.value.paths ?? []) {
    yield* expire(isActive, binding.expirePath, path);
  }
});

/**
 * Receives cache invalidations from a PR's tasks worker on the PR's approved
 * Vercel preview deployment. It verifies the deployment and its database once,
 * from trusted inputs only, and never from request data. Only an exact POST to
 * the deployment's own callback URL, carrying the current preview generation,
 * a JSON body and a Google token for exactly the PR worker's account and that
 * origin, may expire entries. Answers are empty and uncacheable: 204 on
 * success, 401 or 403 for authentication, 405 or 415 for the request's shape,
 * 400 for an invalid payload and a retryable 503 for any mismatch or failure.
 * Logs nothing.
 */
export const previewCacheReceiver = (
  input: PreviewCacheCallbackInput,
  dependencies: PreviewCacheReceiverDependencies
) => {
  const binding = bindReceiver(input, dependencies);
  return (request: Request, isActive: () => boolean = () => true) => {
    if (!binding) return Effect.succeed(emptyResponse(503));
    return receive(binding, request, isActive).pipe(
      Effect.map(() => emptyResponse(204)),
      Effect.catchTag("PreviewCacheRefusal", ({ status }) =>
        Effect.succeed(emptyResponse(status))
      ),
      Effect.catchCause(() => Effect.succeed(emptyResponse(503)))
    );
  };
};
