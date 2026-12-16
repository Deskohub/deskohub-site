// Common checks for both one-time Alchemy deploys. A missing stage and a
// new plan are separate conditions: Alchemy can also label the resumption
// of an interrupted row "create".

import { Credentials, GcpEnvironment } from "@alchemy.run/gcp";
import { Member } from "@alchemy.run/gcp/IAM";
import {
  previewSandboxProject as project,
  previewSandboxRegion as region,
} from "@deskohub/workspace-cloud-run/preview-environment";
import type * as Plan from "alchemy/Plan";
import type { ResourceLike } from "alchemy/Resource";
import type { StackSpec } from "alchemy/Stack";
import { layerWebCrypto } from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import type * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";

export const previewGcpRuntime = (accessToken: Redacted.Redacted<string>) =>
  Layer.mergeAll(
    Layer.succeed(
      Credentials,
      Effect.succeed({ accessToken, projectId: project })
    ),
    Layer.succeed(
      GcpEnvironment,
      Effect.succeed({ accessToken, project, region })
    ),
    FetchHttpClient.layer
  );

// Grant targets depend on the newly created parents. Alchemy defers
// the ownership check for these members until their names resolve.
export const freshCreation = (
  resource: Pick<ResourceLike, "Adopt" | "Type">,
  item: Pick<
    Plan.Create,
    "state" | "renamedFrom" | "deferredAdoption" | "adoptionBlocked"
  >
) =>
  resource.Adopt === false &&
  item.state === undefined &&
  item.renamedFrom === undefined &&
  item.adoptionBlocked === undefined &&
  (resource.Type === Member.Type
    ? item.deferredAdoption?.adopt === false
    : item.deferredAdoption === undefined);

export const fullDeployment = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  count: number
) =>
  count > 0 &&
  plan.selectedFqns === undefined &&
  Object.keys(stack.resources).length === count &&
  Object.keys(plan.resources).length === count &&
  Object.keys(plan.actions).length === 0 &&
  Object.keys(plan.actionDeletions).length === 0 &&
  Object.keys(plan.deletions).length === 0 &&
  !plan.destroy &&
  plan.output === undefined;

export const onlyNewResources = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  types: Readonly<Record<string, string>>
) => {
  const expected = Object.entries(types);
  return (
    fullDeployment(plan, stack, expected.length) &&
    expected.every(([logicalId, type]) => {
      const item = plan.resources[logicalId];
      const resource = stack.resources[logicalId];
      return (
        !!resource &&
        resource.Type === type &&
        item?.action === "create" &&
        item.resource === resource &&
        freshCreation(resource, item)
      );
    })
  );
};

const runtime = Layer.merge(layerWebCrypto, Logger.layer([]));

// Close the scope and release the lease before the controller examines the
// settled stage. Suppress logs and return no provider details on a failure.
export const runPreviewDeploy = async <A, E>(
  deploy: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof runtime>>
) => {
  try {
    const exit = await Effect.runPromiseExit(
      deploy.pipe(Effect.scoped, Effect.provide(runtime))
    );
    return Exit.isSuccess(exit) ? exit.value : undefined;
  } catch {
    return;
  }
};
