// One step of recording one Vercel deployment of one PR's preview: the
// installed Alchemy `GCP.SecretManager.Secret` provider creates exactly the
// deployment's empty regional runtime secret container, and nothing else.
//
// The container is the one `previewDeploymentSecret` names for the PR's
// canonical environment and the deployment, declared at the top level of the
// PR's record stack and stage with the ownership labels Alchemy computes
// there, in the environment's region. Only its exact metadata GET and its
// exact create POST are served: no version, payload, grant, policy, IAM or
// other resource request passes. The plan read and the apply's read must
// both find the container absent, the one create must be allowed for its
// logical ID immediately before it is sent, and its answer and every later
// readback must show exactly this container as the provider leaves it.
// Any refusal, error status, conflict, lost answer or doubt closes the
// provider: there is no retry or adoption.

import { createInternalLabels } from "@alchemy.run/gcp";
import { ownDataFields } from "@deskohub/workspace-cloud-run/data-fields";
import {
  previewDeploymentSecret,
  previewEnvironmentResources,
  previewRecordStack,
  previewSandboxRegion,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  deploymentProviderFields,
  firstCreateTransport,
} from "./preview-first-create-provider";
import {
  decodeNotFound,
  jsonResponse,
  notFoundResponse,
  type PreviewProviderInput,
} from "./preview-provider-http";
import { previewSecretIdentity } from "./preview-secret-identity";

export interface PreviewDeploymentContainerRequest
  extends PreviewProviderInput {
  /** The one Vercel deployment whose runtime secret container is created. */
  readonly deploymentId: string;
  /** Allows the container's one create, by its logical ID, before it. */
  readonly authorize: (logicalId: string) => Promise<boolean>;
}

/** The container a confirmed apply created. */
export interface PreviewDeploymentContainer {
  readonly logicalId: string;
  readonly secretId: string;
  /** Google's creation time, the container's invariant identity. */
  readonly createTime: string;
}

const decodeRequest = Schema.decodeUnknownOption(
  Schema.Struct({
    ...deploymentProviderFields,
  }),
  { onExcessProperty: "error" }
);

/** The labels Alchemy gives `logicalId` in the PR's record stack. */
const recordOwnership = (logicalId: string, stage: string) =>
  Effect.runSync(
    createInternalLabels(logicalId).pipe(
      Effect.provideService(Stack, {
        name: previewRecordStack,
        stage,
        resources: {},
        bindings: {},
        actions: {},
      }),
      Effect.provideService(Stage, stage)
    )
  );

const build = (input: PreviewDeploymentContainerRequest) => {
  // Never run an accessor, and accept no symbol, inherited or extra key.
  const fields = ownDataFields(input);
  const copied =
    fields === undefined
      ? undefined
      : Option.getOrUndefined(decodeRequest(fields));
  if (copied === undefined) return;
  const { prNumber, deploymentId, accessToken, request, authorize } = copied;
  // Each throws for an invalid PR number or deployment ID.
  const resources = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  const stage = resources.environment_id;
  const { secretId, logicalIds } = previewDeploymentSecret(stage, deploymentId);
  const logicalId = logicalIds.secret;
  const ownership = recordOwnership(logicalId, stage);
  if (
    resources.region !== previewSandboxRegion ||
    !secretId.startsWith(resources.secret_prefix) ||
    ownership["alchemy-stage"] !== stage
  )
    return;
  const contract = previewSecretIdentity(logicalId, secretId, ownership);
  const createBody = JSON.stringify(contract.body);

  const transport = firstCreateTransport(
    {
      prNumber,
      accessToken,
      request: (url, init) => request(url, init),
      authorize: (id) => authorize(id),
    },
    [logicalId],
    "record"
  );
  if (!transport) return;
  const { serve, permit, exchange, exclusive, active, refuse } = transport;

  // Reads that found the container absent: the plan's, then the apply's.
  let missing = 0;
  let confirmed: ReturnType<typeof contract.metadata>;

  const read = Effect.fn("PreviewDeploymentContainer.read")(function* (
    expected: ReturnType<typeof contract.metadata> = confirmed
  ) {
    if (!expected && missing >= 2) return yield* refuse;
    const answer = yield* exchange("GET", contract.readUrl);
    if (!active()) return yield* refuse;
    if (!expected) {
      if (answer.status !== 404 || Option.isNone(decodeNotFound(answer.text)))
        return yield* refuse;
      missing++;
      return notFoundResponse();
    }
    const current = contract.metadata(answer.text);
    if (
      answer.status !== 200 ||
      !current ||
      current.createTime !== expected.createTime ||
      current.etag !== expected.etag
    )
      return yield* refuse;
    return jsonResponse(200, answer.text);
  });

  const create = Effect.fn("PreviewDeploymentContainer.create")(function* () {
    // Refuse a conflict before the provider's adoption logic can see it.
    if (confirmed || missing !== 2) return yield* refuse;
    yield* permit(logicalId);
    const answer = yield* exchange("POST", contract.createUrl, createBody);
    if (!active() || answer.status !== 200) return yield* refuse;
    const created = contract.metadata(answer.text);
    if (!created) return yield* refuse;
    // The installed Secret provider can finish from POST alone. Do not
    // let Alchemy settle the row until a separate metadata GET agrees.
    const response = yield* read(created);
    confirmed = created;
    return response;
  });

  const provider = serve({
    // No policy request belongs to this step.
    policy: { prepare: () => undefined },
    verified: () => false,
    resource: ({ url, method, body }) => {
      if (method === "GET" && body === "" && url.href === contract.readUrl)
        return exclusive(logicalId, read());
      if (
        method === "POST" &&
        url.href === contract.createUrl &&
        body === createBody
      )
        return exclusive(logicalId, create());
      return refuse;
    },
    confirmed: () =>
      confirmed === undefined
        ? undefined
        : Object.freeze<PreviewDeploymentContainer>({
            logicalId,
            secretId,
            createTime: confirmed.createTime,
          }),
  });
  return {
    fetch: provider.fetch,
    /** The container has been read as absent, before apply. */
    planned: () => active() && !confirmed && missing >= 1,
    /** The created container, once its create and independent read agree. */
    confirmed: provider.confirmed,
  };
};

/**
 * The fetch for one Alchemy apply that creates the empty runtime secret
 * container of this PR's `deploymentId` in the PR's record stack, `planned`
 * once the container has been read as absent, and `confirmed`, the created
 * container once its create and every readback matched exactly. Undefined
 * for invalid input.
 */
export const previewDeploymentContainerProvider = (
  input: PreviewDeploymentContainerRequest
) => {
  try {
    return build(input);
  } catch {
    return undefined;
  }
};
