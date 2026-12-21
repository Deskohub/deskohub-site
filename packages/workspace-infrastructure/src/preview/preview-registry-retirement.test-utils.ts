// One PR's image repository as the real registry creation leaves it: the
// installed Alchemy GCP Repository provider creates it through the
// preview registry transport against a synthetic Artifact Registry, and
// Alchemy's Apply persists its row in a synthetic state bucket. The
// retirement tests then remove it over the same synthetic transports. No
// network, no credentials.

import {
  previewEnvironmentResources,
  previewEnvironmentState,
  previewImageRegistry,
  previewRegistryLogicalId,
  previewRegistryProps,
  previewRegistryStack,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Redacted from "effect/Redacted";
import { createPreviewRegistry } from "./preview-registry-creation";
import { artifactRegistryOrigin } from "./preview-registry-provider";
import {
  type SyntheticCall,
  type SyntheticStorageOptions,
  syntheticStorage,
  syntheticToken,
} from "./preview-registry-state.test-utils";
import { recordedRequests } from "./request-history.test-utils.mjs";

export const project = "deskohub-workspace-sandbox";
export const region = "europe-west1";
export const accessToken = Redacted.make(syntheticToken);

export const registryOf = (prNumber: number) => {
  const scope = { repositoryId: deskohubRepositoryId, prNumber };
  const environmentId = previewEnvironmentResources(scope).environment_id;
  const registry = previewImageRegistry(environmentId);
  const prefix = `${previewRegistryStack}/${environmentId}/`;
  return {
    environmentId,
    props: previewRegistryProps(scope),
    registry,
    url: `${artifactRegistryOrigin}/v1/${registry.name}`,
    prefix,
    rowKey: `${prefix}${previewRegistryLogicalId}.json`,
    leaseKey: `${prefix}__lease__.json`,
  };
};

const createTimeOf = (prNumber: number) =>
  `2026-12-16T09:00:${String(prNumber % 60).padStart(2, "0")}.123456Z`;

/** The repository Google reports, with Alchemy's ownership labels. */
const liveRepository = (prNumber: number) => {
  const { environmentId, props, registry } = registryOf(prNumber);
  const createTime = createTimeOf(prNumber);
  return {
    name: registry.name,
    format: "DOCKER",
    mode: "STANDARD_REPOSITORY",
    labels: {
      ...props.labels,
      "alchemy-stack": previewRegistryStack.toLowerCase(),
      "alchemy-stage": environmentId,
      "alchemy-id": previewRegistryLogicalId.toLowerCase(),
    },
    dockerConfig: { immutableTags: true },
    createTime,
    updateTime: createTime,
    registryUri: registry.registryUri,
    satisfiesPzi: true,
  };
};

export const notFoundBody = (id: string) => ({
  error: {
    code: 404,
    message: `Repository "${id}" not found`,
    status: "NOT_FOUND",
  },
});

const json = <Body>(status: number, body: Body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

type GoogleIntercept = (
  call: SyntheticCall
) => Response | undefined | Promise<Response | undefined>;

/**
 * One synthetic state bucket and one synthetic Artifact Registry holding
 * the repositories of `prNumbers`. Only the test's own `forget` removes one:
 * every Artifact Registry DELETE, like any unexpected request, fails.
 */
export const syntheticSandbox = (
  prNumbers: ReadonlyArray<number>,
  options?: SyntheticStorageOptions
) => {
  const recordCalls = options?.recordCalls ?? true;
  const storage = syntheticStorage(previewEnvironmentState.bucket, {
    recordCalls,
  });
  const repositories = new Map<string, ReturnType<typeof liveRepository>>();
  const google: Array<SyntheticCall> | undefined = recordCalls ? [] : undefined;
  let intercept: GoogleIntercept | undefined;

  const answer = (prNumber: number, call: SyntheticCall) => {
    const { registry, url } = registryOf(prNumber);
    const parent = `projects/${project}/locations/${region}`;
    const href = call.url.href;
    if (call.method === "GET" && href === url) {
      const repository = repositories.get(registry.name);
      return repository
        ? json(200, repository)
        : json(404, notFoundBody(registry.id));
    }
    if (
      call.method === "POST" &&
      href ===
        `${artifactRegistryOrigin}/v1/${parent}/repositories?repositoryId=${registry.id}`
    ) {
      const repository = liveRepository(prNumber);
      repositories.set(registry.name, repository);
      return json(200, {
        name: `${parent}/operations/create-${prNumber}`,
        done: true,
        response: {
          "@type":
            "type.googleapis.com/google.devtools.artifactregistry.v1.Repository",
          ...repository,
        },
      });
    }
  };

  const request = async (input: string, init: RequestInit) => {
    const url = new URL(input);
    if (url.origin === "https://storage.googleapis.com")
      return storage.request(input, init);
    const call = { method: init.method ?? "GET", url, init };
    google?.push(call);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const intercepted = await intercept?.(call);
    if (intercepted) return intercepted;
    for (const prNumber of prNumbers) {
      const response = answer(prNumber, call);
      if (response) return response;
    }
    throw new Error("Unexpected synthetic Google request");
  };

  /** Creates one PR's repository through the real registry creation. */
  const create = async (prNumber: number) => {
    const receipt = await createPreviewRegistry({
      prNumber,
      accessToken,
      request,
      authorize: async () => true,
    });
    if (!receipt) throw new Error("Expected the registry creation to finish");
    return receipt;
  };

  return {
    storage,
    get google() {
      return recordedRequests(google);
    },
    request,
    create,
    repositories,
    /** Removes the repository from the synthetic registry. */
    forget: (prNumber: number) =>
      repositories.delete(registryOf(prNumber).registry.name),
    /** Answer matching Google requests differently; `undefined` passes through. */
    intercept: (next: GoogleIntercept | undefined) => {
      intercept = next;
    },
  };
};

export type SyntheticSandbox = ReturnType<typeof syntheticSandbox>;
