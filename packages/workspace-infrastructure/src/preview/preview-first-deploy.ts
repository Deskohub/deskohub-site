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

export const onlyNewResources = (
  plan: Plan.Plan<undefined>,
  stack: StackSpec<undefined>,
  types: Readonly<Record<string, string>>
) => {
  const expected = Object.entries(types);
  return (
    expected.length > 0 &&
    Object.keys(stack.resources).length === expected.length &&
    Object.keys(plan.resources).length === expected.length &&
    Object.keys(plan.actions).length === 0 &&
    Object.keys(plan.actionDeletions).length === 0 &&
    Object.keys(plan.deletions).length === 0 &&
    !plan.destroy &&
    plan.output === undefined &&
    expected.every(([logicalId, type]) => {
      const item = plan.resources[logicalId];
      const resource = stack.resources[logicalId];
      return (
        !!resource &&
        resource.Adopt === false &&
        resource.Type === type &&
        item?.action === "create" &&
        item.resource === resource &&
        item.state === undefined &&
        item.renamedFrom === undefined &&
        // IAM member names depend on the newly created parents. Alchemy
        // defers that ownership check until it has resolved their outputs.
        (type === Member.Type
          ? item.deferredAdoption?.adopt === false
          : item.deferredAdoption === undefined) &&
        item.adoptionBlocked === undefined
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
