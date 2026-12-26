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
import {
  Cause,
  Clock,
  Data,
  Duration,
  Effect,
  Exit,
  Fiber,
  Option,
  Redacted,
  Schema,
} from "effect";
import {
  authenticatePreviewTaskCaller,
  type PreviewTaskKeys,
} from "./preview-queue-task";

const topic = "workspace-cache-invalidation";
const deliveryTimeout = "20 seconds";

type CallbackStage = "mint" | "send" | "response";

class PreviewCacheCallbackFailed extends Data.TaggedError(
  "PreviewCacheCallbackFailed"
)<{
  readonly stage: CallbackStage;
  readonly status?: number;
}> {}

class PreviewCacheCallbackTimeout extends Data.TaggedError(
  "PreviewCacheCallbackTimeout"
)<{
  readonly stage: "mint" | "send";
}> {}

/**
 * Everything the cache task reaches outside its arguments. Each member is
 * called only with what the task verified at construction: `mintIdToken`
 * only with the approved frontend origin as its audience, `send` only with a
 * POST to that origin's cache invalidation route.
 */
export interface PreviewCacheTaskTransport {
  /** The Google signing keys incoming task tokens are verified against. */
  readonly keys: PreviewTaskKeys;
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
export const snapshotPreviewWorker = (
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
    const taken = snapshotPreviewWorker(input, transport);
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
const failed = (stage: CallbackStage, status?: number) =>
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

const awaitAbort = (signal: AbortSignal): Effect.Effect<never> =>
  Effect.callback<never>((resume) => {
    if (signal.aborted) {
      resume(Effect.interrupt);
      return;
    }
    const onAbort = () => resume(Effect.interrupt);
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });

const withRequestSignal = <A, E, R>(
  signal: AbortSignal | undefined,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> => {
  if (!(signal instanceof AbortSignal)) return effect;
  if (signal.aborted) return Effect.interrupt;
  return Effect.raceFirst(effect, awaitAbort(signal));
};

interface CacheDelivery {
  readonly callback: Verified["callback"];
  readonly transport: Verified["transport"];
  readonly payload: string;
}

type TimedDelivery = CacheDelivery & { readonly deadline: bigint };

// The transport may wait for its own request to stop while releasing resources.
// Abort first and signal interruption immediately. Waiting for that finalizer
// would let it hold the worker's response past the delivery deadline.
const runCallbackStep = <A>(
  stage: "mint" | "send",
  deadline: bigint,
  start: (signal: AbortSignal) => Effect.Effect<A, unknown>
) =>
  Effect.flatMap(Clock.monotonicTimeNanos, (now) => {
    const expired = () =>
      Effect.fail(new PreviewCacheCallbackTimeout({ stage }));
    if (now >= deadline) return expired();

    const controller = new AbortController();
    return Effect.acquireUseRelease(
      Effect.forkDetach(
        Effect.suspend(() => start(controller.signal)),
        {
          startImmediately: true,
        }
      ),
      (operation) =>
        Fiber.join(operation).pipe(
          Effect.mapError(() => new PreviewCacheCallbackFailed({ stage })),
          // A delayed timer can lose the race even though the budget is spent.
          Effect.tap(() =>
            Effect.flatMap(Clock.monotonicTimeNanos, (received) =>
              received < deadline ? Effect.void : expired()
            )
          )
        ),
      (operation, exit) =>
        Effect.sync(() => controller.abort()).pipe(
          Effect.andThen(
            Effect.forkDetach(Fiber.interrupt(operation), {
              startImmediately: true,
            })
          ),
          Effect.when(Effect.succeed(Exit.isFailure(exit))),
          Effect.asVoid
        )
    ).pipe(
      Effect.timeoutOrElse({
        duration: Duration.nanos(deadline - now),
        orElse: expired,
      })
    );
  });

const callbackDeadline = Clock.monotonicTimeNanos.pipe(
  Effect.map((now) => now + Duration.toNanosUnsafe(deliveryTimeout))
);

const mintCallbackIdentity = ({
  callback,
  transport,
  deadline,
}: TimedDelivery) =>
  runCallbackStep("mint", deadline, () =>
    transport.mintIdToken(callback.audience)
  ).pipe(
    Effect.filterOrFail(
      (token) => Redacted.isRedacted(token) && isBearer(Redacted.value(token)),
      () => new PreviewCacheCallbackFailed({ stage: "mint" })
    )
  );

const sendCallback = ({
  callback,
  transport,
  identity,
  payload,
  deadline,
}: TimedDelivery & { readonly identity: Redacted.Redacted<string> }) =>
  runCallbackStep("send", deadline, (signal) =>
    transport.send(
      new Request(callback.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${Redacted.value(identity)}`,
          "content-type": "application/json",
          [previewGenerationHeader]: callback.generation,
        },
        body: payload,
        redirect: "error",
        signal,
      })
    )
  );

const verifyCallbackResponse = ({
  callback,
  response,
}: CacheDelivery & { readonly response: Response }) => {
  if (!(response instanceof Response)) {
    return Effect.fail(new PreviewCacheCallbackFailed({ stage: "send" }));
  }
  if (!isDirectPreviewResponse(response, callback.url)) {
    return Effect.fail(new PreviewCacheCallbackFailed({ stage: "response" }));
  }
  // Body cleanup must not delay a retry response.
  void response.body?.cancel().catch(() => undefined);
  const status = response.status;
  return Effect.fail(
    new PreviewCacheCallbackFailed({ stage: "response", status })
  ).pipe(Effect.when(Effect.succeed(status !== 204)));
};

const deliverWithinBudget = (delivery: CacheDelivery) =>
  Effect.succeed(delivery).pipe(
    Effect.bind("deadline", () => callbackDeadline),
    Effect.bind("identity", mintCallbackIdentity),
    Effect.bind("response", sendCallback),
    Effect.tap(verifyCallbackResponse),
    Effect.map(() => emptyResponse(204))
  );

const deliver = Effect.fnUntraced(function* (
  request: Request,
  { callback, route, transport }: Verified
) {
  const auth = yield* authenticatePreviewTaskCaller(
    request,
    route,
    transport.keys
  ).pipe(Effect.result);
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

  return yield* deliverWithinBudget({
    callback,
    transport,
    payload: JSON.stringify(encodeRequest(body.value)),
  }).pipe(
    Effect.catchTags({
      PreviewCacheCallbackFailed: ({ stage, status }) => failed(stage, status),
      PreviewCacheCallbackTimeout: ({ stage }) => failed(stage),
    })
  );
});

/**
 * Offline handler for one PR's tasks worker that forwards a cache
 * invalidation task to the PR's approved Vercel deployment. It verifies the
 * worker, the deployment and the queue route once, when built, from a
 * snapshot of `input` and `transport`; later changes to either never reach
 * it. Only a POST to the cache invalidation queue path from this PR's queue
 * naming this runtime's generation, signed by this PR's tasks invoker for the
 * tasks worker audience, with a valid `CacheInvalidationRequest` body, mints
 * one token and sends one callback within a shared 20-second delivery budget.
 *
 * Responses: 503 when the worker did not verify or the request is not this
 * PR's cache invalidation task, before its body is read; the invoker's 401 or
 * 403; 204 for an undecodable body, without a callback; 204 when the frontend
 * answered exactly 204 without a redirect; otherwise a retryable no-store 500
 * (including on mint or send timeout, regardless of retry count), so Cloud
 * Tasks retries. Aborts the outbound `Request.signal` on timeout or
 * cancellation. Does not mount a route, retry, or read a destination from the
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
        ? withRequestSignal(request.signal, deliver(request, verified))
        : Effect.succeed(emptyResponse(503))
    ).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterruptsOnly(cause),
        () =>
          Effect.logError("Preview cache task failed").pipe(
            Effect.annotateLogs({ event: "preview_cache_task_failed" }),
            Effect.as(emptyResponse(500))
          )
      )
    );
};
