import {
  authenticateGoogleInvoker,
  GoogleIdentityKeys,
} from "@deskohub/google-oidc";
import { deliverCloudTask } from "@deskohub/workspace-backend/shared/backend/queue/cloud-tasks-delivery";
import {
  isPreviewTaskRouted,
  type PreviewTaskRoute,
  previewTaskRoute,
} from "@deskohub/workspace-backend/shared/backend/queue/preview-task-delivery";
import type { QueueConsumer } from "@deskohub/workspace-backend/shared/backend/queue/queue-consumer";
import type { previewEnvironmentQueueTopics } from "@deskohub/workspace-cloud-run/preview-environment";
import type { PreviewEnvironmentProofInput } from "@deskohub/workspace-cloud-run/preview-environment-proof";
import { previewCacheHeaders } from "@deskohub/workspace-cloud-run/preview-probe-response";
import { type Context, Effect } from "effect";

/** The Google signing keys a preview task's OIDC token is verified against. */
export type PreviewTaskKeys = Context.Service.Shape<typeof GoogleIdentityKeys>;

/**
 * Authenticates a routed preview task as the PR's tasks invoker, signing for
 * the untagged tasks worker audience, against `keys` only. It fails with the
 * invoker's 401 or 403 and never carries the token or its claims.
 */
export const authenticatePreviewTaskCaller = (
  request: Request,
  route: PreviewTaskRoute,
  keys: PreviewTaskKeys
) =>
  authenticateGoogleInvoker(request, route.invoker).pipe(
    Effect.provideService(GoogleIdentityKeys, keys)
  );

/** Topics whose tasks reach their consumer; cache invalidations have their own task. */
export type PreviewQueueTaskTopic = Exclude<
  keyof typeof previewEnvironmentQueueTopics,
  "workspace-cache-invalidation"
>;

const emptyResponse = (status: number) =>
  new Response(null, { status, headers: previewCacheHeaders });

/** Verifies once; keeps only the route, keys and consumer it was built with. */
const verify = (
  input: Omit<PreviewEnvironmentProofInput, "role">,
  topic: keyof typeof previewEnvironmentQueueTopics,
  consume: QueueConsumer<never>,
  keys: PreviewTaskKeys
) => {
  try {
    if (
      typeof consume !== "function" ||
      typeof keys !== "function" ||
      topic === "workspace-cache-invalidation"
    ) {
      return undefined;
    }
    const route = previewTaskRoute(input, topic);
    return route && { route, topic, consume, keys };
  } catch {
    return undefined;
  }
};

type Verified = NonNullable<ReturnType<typeof verify>>;

const deliver = Effect.fnUntraced(function* (
  request: Request,
  { route, topic, consume, keys }: Verified
) {
  const caller = yield* authenticatePreviewTaskCaller(
    request,
    route,
    keys
  ).pipe(Effect.result);
  if (caller._tag === "Failure") return emptyResponse(caller.failure.status);
  return yield* deliverCloudTask(request, topic, consume, "preview");
});

/**
 * Offline handler for one ordinary topic's Cloud Tasks on a PR's tagged tasks
 * worker. It verifies the worker's runtime once, when built, from a snapshot
 * of `input`, and uses only the injected `keys`, never Google's published
 * set. A task runs `consume` once, in preview mode, only when it is a POST to
 * the topic's path, without a query or fragment, from this PR's queue,
 * naming this runtime's generation, signed by this PR's tasks invoker for
 * the untagged tasks worker audience.
 *
 * Responses: an empty 503 before the body is read when the worker, topic,
 * keys or consumer did not verify, or the request is not routed to this
 * PR's queue; the invoker's empty 401 or 403, also before the body is read;
 * otherwise the Cloud Tasks delivery answer, and an empty 500 when the
 * consumer dies. The cache invalidation topic is refused; it has its own
 * task. Does not mount a route or read ambient settings.
 */
export const previewQueueTask = (
  input: Omit<PreviewEnvironmentProofInput, "role">,
  topic: PreviewQueueTaskTopic,
  consume: QueueConsumer<never>,
  keys: PreviewTaskKeys
): ((request: Request) => Effect.Effect<Response>) => {
  const verified = verify(input, topic, consume, keys);
  return (request) =>
    Effect.suspend(() =>
      verified && isPreviewTaskRouted(request, verified.route)
        ? deliver(request, verified)
        : Effect.succeed(emptyResponse(503))
    ).pipe(
      Effect.catchCause(() =>
        Effect.logError("Preview queue task failed").pipe(
          Effect.annotateLogs({ event: "preview_queue_task_failed" }),
          Effect.as(emptyResponse(500))
        )
      )
    );
};
