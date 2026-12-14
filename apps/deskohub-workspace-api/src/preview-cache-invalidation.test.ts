import { expect, test } from "bun:test";
import { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import {
  enqueueCacheInvalidation,
  QueuedCacheInvalidation,
  reservationInvalidationTags,
} from "@deskohub/workspace-backend/shared/frontend-invalidation-queue";
import {
  previewProject,
  previewRegion,
  previewServiceOrigin,
  taggedCloudRunOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";
import {
  type PreviewTarget,
  previewRoles,
  previewWorkerTag,
} from "@deskohub/workspace-infrastructure/src/preview/preview-services";
import { Effect } from "effect";
import {
  holdCleanupTarget,
  manualPreviewCacheInvalidation,
  manualPreviewDeployments,
  manualPreviewTarget,
  manualPreviewWorkerInvokers,
  publishFromTemplate,
} from "./preview-service-templates.test-utils";

const topic = "workspace-cache-invalidation";

/** A direct publish, as the Cloudinary webhook and discount settlement make. */
const enqueue = enqueueCacheInvalidation(
  { tags: reservationInvalidationTags },
  "synthetic-cache-generation"
);
/** A worker run's reservation write, through the layer worker routes use. */
const invalidate = CacheInvalidation.use((cache) =>
  cache.invalidate(reservationInvalidationTags)
).pipe(Effect.provide(QueuedCacheInvalidation));

const withoutCacheOptIn = manualPreviewDeployments.filter(
  (deployment) => !deployment.cacheInvalidation
);
const cacheDeployments: readonly PreviewTarget[] = [
  { ...manualPreviewTarget, cacheInvalidation: manualPreviewCacheInvalidation },
  {
    ...manualPreviewTarget,
    workerInvokers: manualPreviewWorkerInvokers,
    cacheInvalidation: manualPreviewCacheInvalidation,
  },
  { ...holdCleanupTarget, cacheInvalidation: manualPreviewCacheInvalidation },
];

test.each(previewRoles)(
  "the manual preview %s template refuses cache invalidations without the cache opt-in before any Cloud Tasks request",
  async (role) => {
    // Worker invokers alone give every role Cloud Tasks settings.
    expect(withoutCacheOptIn.some((d) => d.workerInvokers)).toBe(true);
    for (const deployment of withoutCacheOptIn) {
      const direct = await publishFromTemplate(role, deployment, enqueue);
      expect(direct).toMatchObject({
        result: {
          _tag: "Failure",
          failure: { _tag: "QueueMessageSendError", topic },
        },
        requests: [],
      });
      // Worker runs log and ignore the refusal, so their writes still succeed.
      const worker = await publishFromTemplate(role, deployment, invalidate);
      expect(worker).toMatchObject({
        result: { _tag: "Success" },
        requests: [],
      });
    }
  }
);

test.each(previewRoles)(
  "the manual preview %s template publishes cache invalidations to the sandbox queue and its tagged tasks worker on the cache opt-in",
  async (role) => {
    for (const deployment of cacheDeployments) {
      const audience = previewServiceOrigin("tasks-worker");
      const worker = taggedCloudRunOrigin(
        audience,
        previewWorkerTag(deployment)
      );
      const queue = `projects/${previewProject}/locations/${previewRegion}/queues/${topic}`;
      for (const publication of [enqueue, invalidate]) {
        const { requests, result } = await publishFromTemplate(
          role,
          deployment,
          publication
        );
        expect(result._tag).toBe("Success");
        expect(requests).toEqual([
          {
            endpoint: `https://cloudtasks.googleapis.com/v2/${queue}/tasks`,
            body: {
              task: expect.objectContaining({
                httpRequest: expect.objectContaining({
                  url: `${worker}/api/queues/workspace/cache-invalidation`,
                  oidcToken: {
                    audience,
                    serviceAccountEmail:
                      manualPreviewCacheInvalidation.invokerEmail,
                  },
                }),
              }),
            },
          },
        ]);
      }
    }
  }
);
