// The first publishing rollout of one PR's preview: the installed Alchemy
// `GCP.IAM.Member` provider grants each topic's runtimes
// `roles/cloudtasks.enqueuer` on the PR's Cloud Tasks queues, and nothing
// else. The queues and their empty policies come from the original
// foundation; the caller passes each queue's policy etag from it.
//
// Installed provider wire format (alchemy 2.0.0-beta.87, `cloudtasks.queue`
// is body-style): each read is `POST <queue>:getIamPolicy` with the body
// `{"options":{"requestedPolicyVersion":3}}` and no query; each write is
// `POST <queue>:setIamPolicy` with `{"policy":{...}}`, the policy as read
// with the one member added, under the read etag and version. `<queue>` is
// `https://cloudtasks.googleapis.com/v2/projects/<project>/locations/<region>/queues/<id>`.
// A reconcile reads, writes, and reads back; a provider `read` reads once.
//
// Under the shared `previewDirectGrantPolicy` rules, each queue's first
// read must show an empty policy at its foundation etag, and every write
// adds one canonical enqueuer under the current etag. Any refusal, error
// status or conflict closes the provider: there is no retry or adoption.
// Only policy requests are served.

import {
  previewEnvironmentResources,
  previewPublishingGrants,
  previewPublishingLogicalIds,
  previewQueueLogicalIds,
  previewSandboxProject,
  previewSandboxRegion,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { isIamPolicyEtag } from "@deskohub/workspace-cloud-run/preview-provider";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import {
  type PreviewDirectGrantTarget,
  previewDirectGrantPolicy,
} from "./preview-direct-grant-policy";
import type {
  PreviewQueuePublisher,
  PreviewQueueTopic,
} from "./preview-environment-queues";
import { firstCreateTransport } from "./preview-first-create-provider";
import { cloudTasksOrigin } from "./preview-foundation-queues";
import type { PreviewProviderInput } from "./preview-provider-http";

/** Each queue's policy etag, by topic, as the original foundation left it. */
type PreviewQueuePolicies = {
  readonly [T in PreviewQueueTopic]: string;
};

/** One queue's policy as last read back, with its enqueuers in canonical order. */
interface PreviewQueuePolicyEvidence {
  readonly etag: string;
  readonly enqueuers: ReadonlyArray<PreviewQueuePublisher>;
}

/** Every queue's policy immediately before a write, by topic. */
export type PreviewPublishingEvidence = {
  readonly [T in PreviewQueueTopic]: PreviewQueuePolicyEvidence;
};

/** Allows the one enqueuer grant `logicalId` from the state in `evidence`. */
type PreviewPublishingPermission = (
  logicalId: string,
  evidence: PreviewPublishingEvidence
) => Promise<boolean>;

export interface PreviewPublishingRequest extends PreviewProviderInput {
  readonly authorize: PreviewPublishingPermission;
  readonly queuePolicies: PreviewQueuePolicies;
}

const enqueuerRole = "roles/cloudtasks.enqueuer";
const readBody = JSON.stringify({ options: { requestedPolicyVersion: 3 } });

const decodeQueuePolicies = Schema.decodeUnknownOption(
  Schema.Struct(
    Record.map(previewQueueLogicalIds, () =>
      Schema.String.check(Schema.makeFilter(isIamPolicyEtag))
    )
  ),
  { onExcessProperty: "error" }
);

/** A copy of exactly the five topics' canonical etags from a plain map. */
const queuePoliciesOf = (value: PreviewQueuePolicies) => {
  // Throws for anything but an object, so `previewPublishingProvider`
  // refuses it.
  const prototype = Object.getPrototypeOf(value);
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    Object.getOwnPropertySymbols(value).length !== 0
  )
    return;
  return Option.getOrUndefined(decodeQueuePolicies(value));
};

interface PublishingQueue {
  readonly target: PreviewDirectGrantTarget;
  /** Each grant's enqueuer, by grant logical ID. */
  readonly enqueuers: ReadonlyMap<string, PreviewQueuePublisher>;
}

/** Every queue's exact policy target, by topic. Throws on mismatch. */
const publishingQueues = (prNumber: number, pinned: PreviewQueuePolicies) => {
  const resources = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  });
  const domain = `@${previewSandboxProject}.iam.gserviceaccount.com`;
  if (
    resources.project !== previewSandboxProject ||
    resources.region !== previewSandboxRegion
  )
    throw new Error("The preview queue contract does not match");
  // In topic order: the shared constants list each topic in the same order.
  return Record.map(
    previewQueueLogicalIds,
    (logicalId, topic): PublishingQueue => {
      const base = `${cloudTasksOrigin}/v2/projects/${previewSandboxProject}/locations/${previewSandboxRegion}/queues/${resources.queues[topic]}`;
      const enqueuers = new Map<string, PreviewQueuePublisher>();
      const grants = previewPublishingGrants
        .filter((grant) => grant.topic === topic)
        .map(({ account: enqueuer, logicalId: grant }) => {
          const email = resources.service_accounts[enqueuer];
          if (
            (enqueuer !== "api" && enqueuer !== "worker") ||
            !email?.endsWith(domain)
          )
            throw new Error("The preview queue contract does not match");
          enqueuers.set(grant, enqueuer);
          return {
            logicalId: grant,
            role: enqueuerRole,
            member: `serviceAccount:${email}`,
          };
        });
      return {
        enqueuers,
        target: {
          parentId: logicalId,
          getUrl: `${base}:getIamPolicy`,
          getMethod: "POST",
          getBody: readBody,
          setUrl: `${base}:setIamPolicy`,
          freshEtag: pinned[topic],
          grants,
        },
      };
    }
  );
};

const build = ({
  prNumber,
  accessToken,
  request,
  queuePolicies,
  authorize,
}: PreviewPublishingRequest) => {
  const pinned = queuePoliciesOf(queuePolicies);
  if (!pinned || !(authorize instanceof Function)) return;
  const queues = publishingQueues(prNumber, pinned);
  const targets = Object.values(queues).map(({ target }) => target);
  const policy = previewDirectGrantPolicy(targets);

  // Every queue as last read back, or at its foundation etag before its
  // first read. A queue whose write has not read back yet leaves no evidence.
  const evidence = () =>
    Option.all(
      Record.map(queues, ({ target, enqueuers }) =>
        Option.fromUndefinedOr(policy.readBack(target.parentId)).pipe(
          Option.map(
            ({ etag, grants }): PreviewQueuePolicyEvidence =>
              Object.freeze({
                etag,
                enqueuers: Object.freeze(
                  grants.flatMap((id) => enqueuers.get(id) ?? [])
                ),
              })
          )
        )
      )
    ).pipe(
      Option.map((record) => Object.freeze(record)),
      Option.getOrUndefined
    );

  const transport = firstCreateTransport(
    {
      prNumber,
      accessToken,
      request,
      authorize: async (id) => {
        const before: PreviewPublishingEvidence | undefined = evidence();
        return before !== undefined && (await authorize(id, before));
      },
    },
    previewPublishingLogicalIds,
    "publishing"
  );
  if (!transport) return;
  const provider = transport.serve({
    policy,
    // `prepare` names only this PR's queues, which the foundation created.
    verified: () => true,
    resource: () => transport.refuse,
    confirmed: (): PreviewQueuePolicies | undefined =>
      policy.confirmed() === undefined
        ? undefined
        : Option.all(
            Record.map(queues, ({ target }) =>
              Option.fromUndefinedOr(policy.settledEtag(target.parentId))
            )
          ).pipe(
            Option.map((record) => Object.freeze(record)),
            Option.getOrUndefined
          ),
  });
  return {
    ...provider,
    planned: () => transport.active() && policy.allEmpty(),
  };
};

/**
 * The fetch for one Alchemy apply that grants this PR's queue enqueuers,
 * and `confirmed`, each queue's final etag by topic once every grant read
 * back exactly. Undefined for invalid input. `authorize` receives every
 * queue's policy immediately before each write.
 */
export const previewPublishingProvider = (input: PreviewPublishingRequest) => {
  try {
    return build(input);
  } catch {
    return undefined;
  }
};
