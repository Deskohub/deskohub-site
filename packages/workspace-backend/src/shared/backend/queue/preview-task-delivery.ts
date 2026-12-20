import {
  type PreviewEnvironmentProofInput,
  verifyPreviewRuntime,
} from "@deskohub/workspace-cloud-run/preview-environment-proof";
import { previewGenerationHeader } from "@deskohub/workspace-cloud-run/preview-generation";
import { isPreviewTaskTopic } from "@deskohub/workspace-cloud-run/preview-task-destination";
import { Effect } from "effect";
import { deliverCloudTask } from "./cloud-tasks-delivery";
import type { QueueConsumer } from "./queue-consumer";
import {
  type WorkspaceQueueTopic,
  workspaceQueueTopics,
} from "./workspace-queue-topics";

/**
 * What a task delivered to this PR's tasks worker must carry, and the Google
 * account and audience this PR's queue signs its OIDC token as.
 */
export interface PreviewTaskRoute {
  readonly path: string;
  readonly queueId: string;
  readonly generation: string;
  readonly invoker: { readonly email: string; readonly audience: string };
}

/**
 * Verify the tasks worker once and keep only what a delivery is checked
 * against, so later changes to `input` cannot reach the route. Offline;
 * returns undefined for any mismatch and never throws.
 */
export const previewTaskRoute = (
  input: Omit<PreviewEnvironmentProofInput, "role">,
  topic: WorkspaceQueueTopic
): PreviewTaskRoute | undefined => {
  try {
    if (!isPreviewTaskTopic(topic)) return undefined;
    const verified = verifyPreviewRuntime({
      role: "tasks-worker",
      expected: input.expected,
      env: { ...input.env },
      databaseUrl: input.databaseUrl,
    });
    if (!verified) return undefined;
    return Object.freeze({
      path: workspaceQueueTopics[topic],
      queueId: verified.resources.queues[topic],
      generation: verified.proof.generation,
      invoker: Object.freeze({
        email: verified.resources.service_accounts["tasks-invoker"],
        audience: verified.resources.service_origins["tasks-worker"],
      }),
    });
  } catch {
    return undefined;
  }
};

/**
 * The Cloud Run proxy rewrites the origin, so only the path is compared, and
 * a query or fragment, even an empty one, never matches. The queue header is
 * the short queue ID Cloud Tasks sends; a repeated header reads as a
 * comma-joined value and never matches.
 */
export const isPreviewTaskRouted = (
  request: Request,
  route: PreviewTaskRoute
) => {
  try {
    const url = new URL(request.url);
    return (
      request.method === "POST" &&
      url.pathname === route.path &&
      !request.url.includes("?") &&
      !request.url.includes("#") &&
      request.headers.get("x-cloudtasks-queuename") === route.queueId &&
      request.headers.get(previewGenerationHeader) === route.generation
    );
  } catch {
    return false;
  }
};

const unavailable = () =>
  new Response(null, {
    status: 503,
    headers: { "cache-control": "private, no-store" },
  });

/**
 * Offline delivery of one topic's Cloud Tasks to a PR's tagged tasks worker.
 * Verifies the worker's runtime once, when built. A delivery runs `consume`
 * in preview mode only when the worker verified, the topic is one the
 * preview delivers, and the request is a POST to the topic's route from this
 * PR's queue naming this runtime's generation. Any other request gets an
 * empty 503 before its body is read. Does not mount a route or authenticate
 * the caller.
 */
export const previewTaskDelivery = (
  input: Omit<PreviewEnvironmentProofInput, "role">,
  topic: WorkspaceQueueTopic,
  consume: QueueConsumer<never>
): ((request: Request) => Effect.Effect<Response>) => {
  const route = previewTaskRoute(input, topic);
  return (request) =>
    route && isPreviewTaskRouted(request, route)
      ? deliverCloudTask(request, topic, consume, "preview")
      : Effect.sync(unavailable);
};
