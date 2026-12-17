// The create contracts of the service accounts and the empty database secret
// in one PR's preview environment foundation, as Alchemy beta.87's IAM
// ServiceAccount and SecretManager Secret providers create them on a first
// deploy. Nothing here sends a request.
//
// Each descriptor comes from the real draining foundation declaration,
// registered under the PR's own stack and stage, with the ownership labels
// Alchemy computes there. The account description marker repeats the IAM
// provider's private encoder; the tests pin it to the installed provider's
// wire format. Each descriptor names the exact GET
// the provider reads before it creates, the exact POST and its JSON body,
// and an identity check for a 200 answer to either: the invariant ID of the
// one active account or the creation time of the one secret container this
// PR's stack creates, or `undefined` for anything else. An answer passes only
// when the provider would neither patch nor adopt it as somebody else's.
//
// The secret carries no version: Secret Manager metadata cannot show whether
// one was added, so emptiness is the caller's to prove.

import { alchemyLabelKeys, createInternalLabels } from "@alchemy.run/gcp";
import {
  previewAccountLogicalIds,
  previewDatabaseSecretLogicalIds,
  previewEnvironmentResources,
  previewEnvironmentSecretId,
  previewSandboxProject,
  previewSandboxProjectNumber,
  previewSandboxRegion,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import { unboundProviders } from "../stack-registration";
import { previewAccountIds } from "./preview-environment-accounts";
import { declarePreviewEnvironmentDatabase } from "./preview-environment-database";
import { providerTimestampPattern } from "./preview-provider-time";

/** IAM's global host, as the installed ServiceAccount provider calls it. */
const iamOrigin = "https://iam.googleapis.com";
/** Secret Manager's global host, as the installed Secret provider calls it. */
const secretManagerOrigin = "https://secretmanager.googleapis.com";

/** The create contract of one foundation resource. */
export interface PreviewFoundationIdentity {
  /** The resource's top-level logical ID in the PR's environment stack. */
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
   * The invariant identity in a 200 POST or GET answer: the account's unique
   * ID or the secret's creation time. `undefined` unless the answer is
   * exactly this PR's resource as the provider leaves it after a create.
   */
  readonly identity: (text: string) => string | undefined;
}

const exact = { onExcessProperty: "error" } as const;
export const previewAccountIdPattern = /^[1-9][0-9]{0,29}$/;
const etag = /^[A-Za-z0-9+/="_-]{1,256}$/;

type Ownership = Readonly<Record<string, string>>;

/** Exactly the three Alchemy ownership labels of one resource. */
const ownershipSchema = (labels: Ownership) =>
  Schema.Struct({
    [alchemyLabelKeys.stack]: Schema.Literal(
      labels[alchemyLabelKeys.stack] ?? ""
    ),
    [alchemyLabelKeys.stage]: Schema.Literal(
      labels[alchemyLabelKeys.stage] ?? ""
    ),
    [alchemyLabelKeys.id]: Schema.Literal(labels[alchemyLabelKeys.id] ?? ""),
  });

const regionalReplication = Schema.Struct({
  userManaged: Schema.Struct({
    replicas: Schema.Tuple([
      Schema.Struct({ location: Schema.Literal(previewSandboxRegion) }),
    ]),
  }),
});

/** An empty map or list, as Google may return for a field nobody set. */
const unsetRecord = Schema.optionalKey(
  Schema.Record(Schema.String, Schema.Never)
);

const accountIdentity = (
  logicalId: string,
  accountId: string,
  ownership: Ownership
): PreviewFoundationIdentity => {
  const email = `${accountId}@${previewSandboxProject}.iam.gserviceaccount.com`;
  const name = `projects/${previewSandboxProject}/serviceAccounts/${email}`;
  // No display name or description is declared, so the description is the
  // provider's ownership marker alone; it would PATCH any other value.
  const description = `[alchemy ${Object.values(alchemyLabelKeys)
    .map((key) => `${key}=${ownership[key]}`)
    .join(" ")}]`;
  const decode = Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({
        name: Schema.Literal(name),
        projectId: Schema.Literal(previewSandboxProject),
        uniqueId: Schema.String.check(
          Schema.isPattern(previewAccountIdPattern)
        ),
        email: Schema.Literal(email),
        description: Schema.Literal(description),
        displayName: Schema.optionalKey(Schema.Literal("")),
        oauth2ClientId: Schema.optionalKey(
          Schema.String.check(Schema.isPattern(previewAccountIdPattern))
        ),
        etag: Schema.optionalKey(Schema.String.check(Schema.isPattern(etag))),
        disabled: Schema.optionalKey(Schema.Literal(false)),
      })
    ),
    exact
  );
  return {
    logicalId,
    readUrl: `${iamOrigin}/v1/${name}`,
    createUrl: `${iamOrigin}/v1/projects/${previewSandboxProject}/serviceAccounts`,
    body: { accountId, serviceAccount: { description } },
    readAfterCreate: true,
    identity: (text) =>
      Option.getOrUndefined(
        Option.map(decode(text), (account) => account.uniqueId)
      ),
  };
};

const secretIdentity = (
  logicalId: string,
  secretId: string,
  ownership: Ownership
): PreviewFoundationIdentity => {
  // Secret Manager names the project by number; the repo accepts either.
  const names = [previewSandboxProject, previewSandboxProjectNumber].map(
    (project) => `projects/${project}/secrets/${secretId}`
  );
  const decode = Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({
        name: Schema.Literals(names),
        replication: regionalReplication,
        createTime: Schema.String.check(
          Schema.isPattern(providerTimestampPattern)
        ),
        labels: ownershipSchema(ownership),
        etag: Schema.optionalKey(Schema.String.check(Schema.isPattern(etag))),
        annotations: unsetRecord,
        versionAliases: unsetRecord,
        topics: Schema.optionalKey(Schema.Tuple([])),
      })
    ),
    exact
  );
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
    identity: (text) =>
      Option.getOrUndefined(
        Option.map(decode(text), (secret) => secret.createTime)
      ),
  };
};

const unexpected = () => {
  throw new Error("The preview foundation declaration is unexpected");
};

/**
 * Registers the PR's draining foundation in a fresh in-memory copy of its
 * own stack, checks each account and the secret against the contract, and
 * derives their create contracts with the ownership labels Alchemy computes
 * in that stack.
 */
const foundationIdentities = Effect.fn("PreviewFoundationIdentities.derive")(
  function* (prNumber: number) {
    const { resources } = yield* declarePreviewEnvironmentDatabase({
      prNumber,
      mode: "draining",
    });
    const stack = yield* Stack;
    const registered = Object.entries(stack.resources).filter(
      ([, resource]) =>
        resource.Type === "GCP.IAM.ServiceAccount" ||
        resource.Type === "GCP.SecretManager.Secret"
    );
    const secretLogicalId = previewDatabaseSecretLogicalIds.secret;
    const logicalIds = new Set<string>([
      ...Object.values(previewAccountLogicalIds),
      secretLogicalId,
    ]);
    if (
      registered.length !== logicalIds.size ||
      !registered.every(([id]) => logicalIds.has(id))
    ) {
      return unexpected();
    }
    const declaredProps = (logicalId: string) =>
      stack.resources[logicalId]?.Props;
    const ownershipOf = Effect.fn(function* (logicalId: string) {
      const labels = yield* createInternalLabels(logicalId);
      return labels[alchemyLabelKeys.stage] === resources.environment_id
        ? labels
        : unexpected();
    });

    const accountIds = yield* previewAccountIds(resources);
    const accounts = yield* Effect.all(
      Record.collect(
        previewAccountLogicalIds,
        Effect.fn(function* (role, logicalId) {
          const accountId = accountIds[role];
          const declared = Schema.Struct({
            project: Schema.Literal(previewSandboxProject),
            accountId: Schema.Literal(accountId),
          });
          const props = Schema.decodeUnknownOption(declared)(
            declaredProps(logicalId),
            exact
          );
          if (Option.isNone(props)) return unexpected();
          return accountIdentity(
            logicalId,
            accountId,
            yield* ownershipOf(logicalId)
          );
        })
      )
    );

    const secretId = previewEnvironmentSecretId(
      resources.environment_id,
      "database"
    );
    const declaredSecret = Schema.Struct({
      secretId: Schema.Literal(secretId),
      replication: regionalReplication,
    });
    const secretProps = Schema.decodeUnknownOption(declaredSecret)(
      declaredProps(secretLogicalId),
      exact
    );
    if (Option.isNone(secretProps)) return unexpected();
    const secret = secretIdentity(
      secretLogicalId,
      secretId,
      yield* ownershipOf(secretLogicalId)
    );
    return [...accounts, secret];
  }
);

/**
 * The create contracts of one PR's five service accounts and its empty
 * database secret, accounts first in role order. Throws for an invalid PR
 * number or a declaration that no longer matches these contracts.
 */
export const previewFoundationIdentities = (
  prNumber: number
): ReadonlyArray<PreviewFoundationIdentity> => {
  const { stage, stack } = previewEnvironmentResources({
    repositoryId: deskohubRepositoryId,
    prNumber,
  }).state;
  const registration = foundationIdentities(prNumber).pipe(
    Effect.provide(unboundProviders),
    Effect.provideService(Stack, {
      name: stack,
      stage,
      resources: {},
      bindings: {},
      actions: {},
    }),
    Effect.provideService(Stage, stage)
  );
  return Effect.runSync(registration);
};
