import { IAM, providers, state } from "@alchemy.run/gcp";
import { Queue } from "@alchemy.run/gcp/CloudTasks";
import { Service } from "@alchemy.run/gcp/Run/Service";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  GcpProjectId,
  GcpRegion,
  GcsBucketName,
} from "./src/config/stack-config";
import { workspaceGoogleApiAccess } from "./src/gcp-access";
import {
  PreviewTarget,
  previewProject,
  previewProjectNumber,
  previewRegion,
  previewRoles,
  previewRuntimeAccounts,
  previewServiceProps,
  previewStage,
  previewStateBucket,
  stackManagedTasksInvoker,
} from "./src/preview/preview-services";
import { verifyStackTarget } from "./src/stack-target";

const verifyTarget = verifyStackTarget({
  stage: previewStage,
  projectId: Schema.decodeSync(GcpProjectId)(previewProject),
  region: Schema.decodeSync(GcpRegion)(previewRegion),
  stateBucket: Schema.decodeSync(GcsBucketName)(previewStateBucket),
}).pipe(Effect.provide(workspaceGoogleApiAccess), Effect.orDie);

export default Alchemy.Stack(
  "DeskohubWorkspaceBackendPreview",
  {
    providers: providers(),
    state: Layer.mergeAll(
      state({ bucketName: previewStateBucket }),
      Layer.effectDiscard(verifyTarget)
    ),
  },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    if (stage !== previewStage) {
      return yield* Effect.die(
        "Backend preview requires its dedicated pilot stage"
      );
    }
    const target = yield* Config.option(
      Config.schema(
        Schema.fromJsonString(PreviewTarget),
        "WORKSPACE_PREVIEW_TARGET"
      )
    ).pipe(Effect.map(Option.getOrUndefined), Effect.orDie);
    const services = yield* Effect.forEach(previewRoles, (role) => {
      const service = previewServiceProps(role, target);
      return Service(service.serviceId, service);
    });
    if (target?.cacheInvalidation) {
      const queue = yield* Queue("PreviewCacheInvalidationQueue", {
        queueId: "workspace-cache-invalidation",
        location: previewRegion,
        retryConfig: {
          maxAttempts: 5,
          maxRetryDuration: "3600s",
          minBackoff: "60s",
          maxBackoff: "900s",
          maxDoublings: 4,
        },
      });
      const invoker = target.cacheInvalidation.invokerEmail;
      // Paired invokers are granted outside this stack and survive cache removal.
      const managedInvoker = stackManagedTasksInvoker(target);
      if (managedInvoker) {
        yield* IAM.Member("PreviewCacheInvalidationInvoker", {
          kind: "run.service",
          name: services[0].name,
          role: "roles/run.invoker",
          member: `serviceAccount:${managedInvoker}`,
        });
      }
      yield* IAM.Member("PreviewCloudTasksTokenCreator", {
        kind: "iam.serviceAccount",
        name: `projects/${previewProject}/serviceAccounts/${invoker}`,
        role: "roles/iam.serviceAccountTokenCreator",
        member: `serviceAccount:service-${previewProjectNumber}@gcp-sa-cloudtasks.iam.gserviceaccount.com`,
      });
      for (const [workload, runtime] of [
        ["Api", previewRuntimeAccounts.api],
        ["Worker", previewRuntimeAccounts.worker],
      ]) {
        yield* IAM.Member(`PreviewCacheInvalidationEnqueuer${workload}`, {
          kind: "cloudtasks.queue",
          name: queue.name,
          role: "roles/cloudtasks.enqueuer",
          member: `serviceAccount:${runtime}`,
        });
        yield* IAM.Member(`PreviewCacheInvalidationActAs${workload}`, {
          kind: "iam.serviceAccount",
          name: `projects/${previewProject}/serviceAccounts/${invoker}`,
          role: "roles/iam.serviceAccountUser",
          member: `serviceAccount:${runtime}`,
        });
      }
    }
    return {};
  })
);
