import { statusAfterUpdate } from "./preview-settled-rows";
// Common checks for the first Alchemy deploys. A missing stage and a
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

type OwnershipChange = Pick<
  Plan.ApplyNodeBase,
  "renamedFrom" | "adoptionBlocked" | "drift"
>;

export const noAdoptionOrRepair = (
  resource: Pick<ResourceLike, "Adopt">,
  item: OwnershipChange
) =>
  resource.Adopt === false &&
  item.renamedFrom === undefined &&
  item.adoptionBlocked === undefined &&
  item.drift === undefined;

// Alchemy defers ownership while creating a parent. The queue grant
// plan has only settled parents, so it must have proved absence already.
type MemberCheck = "deferred" | "checked";
export const freshCreation = (
  resource: Pick<ResourceLike, "Adopt" | "Type">,
  item: OwnershipChange & Pick<Plan.Create, "state" | "deferredAdoption">,
  ownership: MemberCheck = "deferred"
) =>
  noAdoptionOrRepair(resource, item) &&
  item.state === undefined &&
  (resource.Type === Member.Type && ownership === "deferred"
    ? item.deferredAdoption?.adopt === false
    : item.deferredAdoption === undefined);

// An existing resource may only change the downstream edges the state
// store permits. No cloud changes, renames or repair operations are allowed.
export const unchangedResource = (
  resource: Pick<ResourceLike, "Adopt">,
  item: OwnershipChange & {
    readonly state: Pick<Plan.NoopUpdate["state"], "status">;
  }
) => noAdoptionOrRepair(resource, item) && item.state.status === "created";

export const fullDeployment = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  count: number,
  removed = 0
) =>
  plan.selectedFqns === undefined &&
  Object.keys(stack.resources).length === count &&
  Object.keys(plan.resources).length === count &&
  Object.keys(plan.actions).length === 0 &&
  Object.keys(plan.actionDeletions).length === 0 &&
  Object.keys(plan.deletions).length === removed &&
  !plan.destroy &&
  plan.output === undefined;

type ResourceTypes = Readonly<Record<string, string>>;

export const unchangedAfterUpdate = (
  logicalId: string,
  resource: Pick<ResourceLike, "Adopt">,
  item: Plan.NoopUpdate
) =>
  noAdoptionOrRepair(resource, item) &&
  !Object.hasOwn(item.state, "old") &&
  item.state.status === statusAfterUpdate(logicalId);

const matchesPlan = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  types: ResourceTypes,
  action: "create" | "noop" | "updated",
  ownership: MemberCheck = "deferred"
) =>
  Object.entries(types).every(([logicalId, type]) => {
    const item = plan.resources[logicalId];
    const resource = stack.resources[logicalId];
    if (!resource || resource.Type !== type || item?.resource !== resource)
      return false;
    return action === "create"
      ? item.action === "create" && freshCreation(resource, item, ownership)
      : item.action === "noop" &&
          (action === "updated"
            ? unchangedAfterUpdate(logicalId, resource, item)
            : unchangedResource(resource, item));
  });

// A removal still needs every retained resource declared and unchanged.
// Check each delete node against the exact former member separately.
export const onlyRetainedResources = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  settled: ResourceTypes,
  removed: number
) =>
  removed > 0 &&
  fullDeployment(plan, stack, Object.keys(settled).length, removed) &&
  matchesPlan(plan, stack, settled, "noop");

export const onlyUpdatedRetainedResources: typeof onlyRetainedResources = (
  plan,
  stack,
  settled,
  removed
) =>
  removed > 0 &&
  fullDeployment(plan, stack, Object.keys(settled).length, removed) &&
  matchesPlan(plan, stack, settled, "updated");

// Match every earlier declaration and allow only the named new resources.
export const onlyNewResources = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  additions: ResourceTypes,
  settled: ResourceTypes = {},
  ownership: MemberCheck = "deferred"
) => {
  const count = Object.keys(additions).length;
  return (
    count > 0 &&
    fullDeployment(plan, stack, count + Object.keys(settled).length) &&
    matchesPlan(plan, stack, settled, "noop") &&
    matchesPlan(plan, stack, additions, "create", ownership)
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
