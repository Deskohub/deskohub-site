import { describe, expect, test } from "bun:test";
import * as ArtifactRegistry from "@alchemy.run/gcp/ArtifactRegistry";
import {
  createInternalLabels,
  hasAlchemyLabels,
} from "@alchemy.run/gcp/Labels";
import {
  previewEnvironmentLabels,
  previewEnvironmentResources,
  previewEnvironmentState,
  previewImageRegistry,
  previewRegistryLogicalId,
  previewRegistryStack,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import { evaluate } from "../stack-evaluation.test-utils";
import { previewAction } from "./preview-environment.test-utils";
import {
  declarePreviewRegistry,
  registerPreviewRegistry,
} from "./preview-registry";

const environmentId = (prNumber: number) =>
  previewEnvironmentResources({ repositoryId: deskohubRepositoryId, prNumber })
    .environment_id;

const declare = (
  prNumber: number,
  stage = environmentId(prNumber),
  stack = { name: previewRegistryStack, stage }
) =>
  evaluate(
    declarePreviewRegistry(prNumber).pipe(
      Effect.provideService(Alchemy.Stage, stage)
    ),
    stack
  );

const registered = async (prNumber: number) => {
  const resources = await registerPreviewRegistry(prNumber);
  if (!resources) throw new Error("registration refused");
  return resources;
};

const ownershipLabels = (
  logicalId: string,
  { name, stage }: { readonly name: string; readonly stage: string }
) =>
  Effect.runPromise(
    createInternalLabels(logicalId).pipe(
      Effect.provideService(Alchemy.Stage, stage),
      Effect.provideService(Stack, {
        name,
        stage,
        resources: {},
        bindings: {},
        actions: {},
      })
    )
  );

describe("per-PR preview image repository", () => {
  test("leaves no stack output beside the repository state row", async () => {
    const { exit } = await declare(1878);
    if (exit._tag === "Failure") throw new Error("declaration failed");
    expect(exit.value).toBeUndefined();
  });

  test("registers exactly the PR's repository at the top level", async () => {
    const resources = await registered(1878);
    expect(Object.keys(resources)).toEqual([previewRegistryLogicalId]);
    expect(previewRegistryLogicalId).toBe("PreviewImageRepository");
    const repository = resources[previewRegistryLogicalId];
    expect(repository?.Type).toBe("GCP.ArtifactRegistry.Repository");
    expect(repository?.LogicalId).toBe(previewRegistryLogicalId);
    expect(repository?.FQN).toBe(previewRegistryLogicalId);
    expect(repository?.Namespace).toBeUndefined();
    expect(Reflect.get(repository ?? {}, "Provider")).toBe(
      ArtifactRegistry.Repository.Provider
    );
  });

  test("declares an immutable Docker repository named for the PR", async () => {
    const id = environmentId(1878);
    const resources = await registered(1878);
    expect(resources[previewRegistryLogicalId]?.Props).toEqual({
      repositoryId: `${id}-images`,
      location: "europe-west1",
      format: "DOCKER",
      mode: "STANDARD_REPOSITORY",
      labels: {
        [previewEnvironmentLabels.environment]: id,
        [previewEnvironmentLabels.repository]: String(deskohubRepositoryId),
        [previewEnvironmentLabels.pr]: "1878",
      },
      dockerConfig: { immutableTags: true },
    });
    expect(previewImageRegistry(id).id).toBe(`${id}-images`);
  });

  test("registers the same repository on every update of a PR", async () => {
    const [first, second] = [await registered(1878), await registered(1878)];
    expect(second[previewRegistryLogicalId]?.Props).toEqual(
      first[previewRegistryLogicalId]?.Props
    );
  });

  test("never adopts a repository it does not own", async () => {
    const repository = (await registered(1878))[previewRegistryLogicalId];
    expect(repository?.Adopt).toBe(false);
    expect(repository?.FormerFqns).toBeUndefined();
    // An ambient adopt policy, such as `--adopt`, does not reach it.
    const stage = environmentId(1878);
    const { exit, resources } = await evaluate(
      declarePreviewRegistry(1878).pipe(
        adopt(true),
        Effect.provideService(Alchemy.Stage, stage)
      ),
      { name: previewRegistryStack, stage }
    );
    expect(exit._tag).toBe("Success");
    expect(resources[previewRegistryLogicalId]?.Adopt).toBe(false);
  });

  test("keeps concurrent sibling PRs at the same head disjoint", async () => {
    const [first, second] = await Promise.all([
      registered(1878),
      registered(1879),
    ]);
    const a = first[previewRegistryLogicalId]?.Props;
    const b = second[previewRegistryLogicalId]?.Props;
    expect(a?.repositoryId).toBe(`${environmentId(1878)}-images`);
    expect(b?.repositoryId).toBe(`${environmentId(1879)}-images`);
    expect(a?.repositoryId).not.toBe(b?.repositoryId);
    expect(a?.labels).not.toEqual(b?.labels);
  });

  test("accepts the registered props and provider labels only with their own state row", async () => {
    const { setup, sha } = await previewAction("provider-inventory.test-utils");
    const { registryKey } = await previewAction("registry.test-utils");
    const { observeManagedRegistry } = await previewAction("managed-registry");
    const suite = setup();
    const candidate = suite.add(1878, sha("a"), null);
    const desired = candidate.requested.environment;
    const { request, sandboxAccessToken } = suite.controller(candidate);
    const observe = () =>
      observeManagedRegistry({
        desired,
        request,
        accessToken: sandboxAccessToken,
      });
    const props = (await registered(1878))[previewRegistryLogicalId]?.Props;
    const row = suite.registryState.objects.get(registryKey(desired));
    const [policy] = suite.repositories.values();
    row.body.props = props;
    const labels = await ownershipLabels(previewRegistryLogicalId, {
      name: previewRegistryStack,
      stage: desired.environment_id,
    });
    policy.labels = { ...props?.labels, ...labels };
    expect(await observe()).toEqual({
      state: "present",
      value: { created: policy.createTime, generation: row.generation },
    });
    row.body.attr.createTime = "2026-12-01T10:00:01Z";
    expect((await observe()).state).toBe("unknown");
    row.body.attr.createTime = policy.createTime;
    policy.labels = {
      ...props?.labels,
      ...labels,
      "alchemy-stage": environmentId(1879),
    };
    expect((await observe()).state).toBe("unknown");
    expect(suite.writes).toEqual([]);
  });

  test("lives in its own stack, apart from the service stack", async () => {
    expect(previewRegistryStack).toBe("DeskohubWorkspacePreviewRegistry");
    expect(previewRegistryStack).not.toBe(previewEnvironmentState.stack);
    const stage = environmentId(1878);
    const { exit, resources } = await declare(1878, stage, {
      name: previewEnvironmentState.stack,
      stage,
    });
    expect(exit._tag).toBe("Failure");
    expect(resources).toEqual({});
  });

  test("refuses any stage but the PR's own", async () => {
    const own = environmentId(1878);
    for (const [stage, stack] of [
      [environmentId(1879), { name: previewRegistryStack, stage: own }],
      [own, { name: previewRegistryStack, stage: environmentId(1879) }],
      [environmentId(1879), undefined],
      ["sandbox", undefined],
    ] as const) {
      const { exit, resources } = await declare(1878, stage, stack);
      expect(exit._tag).toBe("Failure");
      expect(resources).toEqual({});
    }
  });

  test("refuses invalid PR numbers", async () => {
    for (const prNumber of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1_000_000_000,
      "1878",
      { toString: () => "1878" },
      { valueOf: () => 1878 },
      null,
      undefined,
    ]) {
      expect(
        await Reflect.apply(registerPreviewRegistry, undefined, [prNumber])
      ).toBeUndefined();
      const { exit, resources } = await evaluate(
        Reflect.apply(declarePreviewRegistry, undefined, [prNumber]).pipe(
          Effect.provideService(Alchemy.Stage, environmentId(1878))
        ),
        { name: previewRegistryStack, stage: environmentId(1878) }
      );
      expect(exit._tag).toBe("Failure");
      expect(resources).toEqual({});
    }
  });

  test("the provider tags it as owned by the PR's registry stack alone", async () => {
    const stage = environmentId(1878);
    const registry = { name: previewRegistryStack, stage };
    const labels = await ownershipLabels(previewRegistryLogicalId, registry);
    expect(labels).toEqual({
      "alchemy-stack": "deskohubworkspacepreviewregistry",
      "alchemy-stage": stage,
      "alchemy-id": "previewimagerepository",
    });
    // The declared labels never claim or shadow Alchemy's ownership labels.
    const props = (await registered(1878))[previewRegistryLogicalId]?.Props;
    for (const key of Object.keys(props?.labels ?? {})) {
      expect(key).not.toStartWith("alchemy-");
    }
    const owns = (scope: { readonly name: string; readonly stage: string }) =>
      Effect.runPromise(
        hasAlchemyLabels(previewRegistryLogicalId, {
          ...props?.labels,
          ...labels,
        }).pipe(
          Effect.provideService(Alchemy.Stage, scope.stage),
          Effect.provideService(Stack, {
            ...scope,
            resources: {},
            bindings: {},
            actions: {},
          })
        )
      );
    expect(await owns(registry)).toBe(true);
    expect(await owns({ name: previewEnvironmentState.stack, stage })).toBe(
      false
    );
    expect(
      await owns({ name: previewRegistryStack, stage: environmentId(1879) })
    ).toBe(false);
  });
});
