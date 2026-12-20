// The create contract of one empty regional Secret Manager container, as
// Alchemy beta.87's SecretManager Secret provider creates it on a first
// deploy under one PR's stack and stage. Nothing here sends a request.
//
// The contract names the exact GET the provider reads before it creates,
// the exact POST and its JSON body, and an identity check for a 200 answer
// to either: the creation time of exactly this container as the provider
// leaves it after a create, with exactly its three Alchemy ownership labels,
// or `undefined` for anything the provider would patch or adopt.
//
// The container carries no version: Secret Manager metadata cannot show
// whether one was added, so emptiness is the caller's to prove.

import { alchemyLabelKeys } from "@alchemy.run/gcp";
import {
  previewSandboxProject,
  previewSandboxProjectNumber,
  previewSandboxRegion,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { providerTimestampPattern } from "./preview-provider-time";

/** Secret Manager's global host, as the installed Secret provider calls it. */
const secretManagerOrigin = "https://secretmanager.googleapis.com";

/** The create contract of one resource a first deploy creates. */
export interface PreviewCreateContract {
  /** The resource's top-level logical ID in its PR's stack. */
  readonly logicalId: string;
  /** The GET the provider sends to read the resource, before and after. */
  readonly readUrl: string;
  /** The POST the provider sends to create the resource. */
  readonly createUrl: string;
  /** The exact JSON body of that POST. */
  readonly body: object;
  /** Whether the provider reads the resource again after its POST. */
  readonly readAfterCreate: boolean;
  /**
   * The invariant identity in a 200 POST or GET answer, such as an account's
   * unique ID or a secret's creation time. `undefined` unless the answer is
   * exactly this PR's resource as the provider leaves it after a create.
   */
  readonly identity: (text: string) => string | undefined;
}

/** The Alchemy ownership labels of one resource, by label key. */
export type PreviewOwnership = Readonly<Record<string, string>>;

/** A Google etag, as IAM and Secret Manager answer one. */
export const previewEtagPattern = /^[A-Za-z0-9+/="_-]{1,256}$/;

/** Replication in the sandbox region alone. */
export const previewRegionalReplication = Schema.Struct({
  userManaged: Schema.Struct({
    replicas: Schema.Tuple([
      Schema.Struct({ location: Schema.Literal(previewSandboxRegion) }),
    ]),
  }),
});

/** Exactly the three Alchemy ownership labels of one resource. */
const ownershipSchema = (labels: PreviewOwnership) =>
  Schema.Struct({
    [alchemyLabelKeys.stack]: Schema.Literal(
      labels[alchemyLabelKeys.stack] ?? ""
    ),
    [alchemyLabelKeys.stage]: Schema.Literal(
      labels[alchemyLabelKeys.stage] ?? ""
    ),
    [alchemyLabelKeys.id]: Schema.Literal(labels[alchemyLabelKeys.id] ?? ""),
  });

/** An empty map or list, as Google may return for a field nobody set. */
const unsetRecord = Schema.optionalKey(
  Schema.Record(Schema.String, Schema.Never)
);

/**
 * The create contract of the empty regional secret container `secretId`,
 * declared under `logicalId` with the ownership labels Alchemy computes for
 * it in its PR's stack.
 */
export const previewSecretIdentity = (
  logicalId: string,
  secretId: string,
  ownership: PreviewOwnership
) => {
  // Secret Manager names the project by number; the repo accepts either.
  const names = [previewSandboxProject, previewSandboxProjectNumber].map(
    (project) => `projects/${project}/secrets/${secretId}`
  );
  const decode = Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({
        name: Schema.Literals(names),
        replication: previewRegionalReplication,
        createTime: Schema.String.check(
          Schema.isPattern(providerTimestampPattern)
        ),
        labels: ownershipSchema(ownership),
        etag: Schema.optionalKey(
          Schema.String.check(Schema.isPattern(previewEtagPattern))
        ),
        annotations: unsetRecord,
        versionAliases: unsetRecord,
        topics: Schema.optionalKey(Schema.Tuple([])),
      })
    ),
    { onExcessProperty: "error" }
  );
  const metadata = (text: string) => Option.getOrUndefined(decode(text));
  const parent = `projects/${previewSandboxProject}`;
  return {
    logicalId,
    readUrl: `${secretManagerOrigin}/v1/${parent}/secrets/${secretId}`,
    createUrl: `${secretManagerOrigin}/v1/${parent}/secrets?secretId=${secretId}`,
    body: {
      replication: {
        userManaged: { replicas: [{ location: previewSandboxRegion }] },
      },
      labels: ownership,
    },
    readAfterCreate: false,
    identity: (text) => metadata(text)?.createTime,
    metadata,
  } satisfies PreviewCreateContract & { readonly metadata: typeof metadata };
};
