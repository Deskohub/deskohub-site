// The create contracts of the service accounts and the empty database and
// settings secrets in one PR's preview environment foundation, as Alchemy
// beta.87's IAM ServiceAccount and SecretManager Secret providers create them
// on a first deploy. Nothing here sends a request.
//
// Each descriptor comes from the real draining foundation declaration,
// registered under the PR's own stack and stage, with the ownership labels
// Alchemy computes there. The account description marker repeats the IAM
// provider's private encoder; the tests pin it to the installed provider's
// wire format. Each descriptor names the exact GET
// the provider reads before it creates, the exact POST and its JSON body,
// and an identity check for a 200 answer to either: the invariant ID of the
// one active account or the creation time of each secret container this
// PR's stack creates, or `undefined` for anything else. An answer passes only
// when the provider would neither patch nor adopt it as somebody else's.
//
// Each secret carries no version: Secret Manager metadata cannot show whether
// one was added, so emptiness is the caller's to prove.

import { alchemyLabelKeys, createInternalLabels } from "@alchemy.run/gcp";
import {
  previewAccountLogicalIds,
  previewEnvironmentResources,
  previewEnvironmentSecretId,
  previewFoundationSecrets,
  previewSandboxProject,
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
import {
  type PreviewCreateContract,
  type PreviewOwnership,
  previewEtagPattern,
  previewRegionalReplication,
  previewSecretIdentity,
} from "./preview-secret-identity";

/** IAM's global host, as the installed ServiceAccount provider calls it. */
const iamOrigin = "https://iam.googleapis.com";

/** The create contract of one foundation resource. */
export type PreviewFoundationIdentity = PreviewCreateContract;

const exact = { onExcessProperty: "error" } as const;
export const previewAccountIdPattern = /^[1-9][0-9]{0,29}$/;

const accountIdentity = (
  logicalId: string,
  accountId: string,
  ownership: PreviewOwnership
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
        etag: Schema.optionalKey(
          Schema.String.check(Schema.isPattern(previewEtagPattern))
        ),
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
    const logicalIds = new Set<string>([
      ...Object.values(previewAccountLogicalIds),
      ...Object.values(previewFoundationSecrets).map(({ secret }) => secret),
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

    const secrets = yield* Effect.all(
      Record.collect(
        previewFoundationSecrets,
        Effect.fn(function* (purpose, { secret: secretLogicalId }) {
          const secretId = previewEnvironmentSecretId(
            resources.environment_id,
            purpose
          );
          const declaredSecret = Schema.Struct({
            secretId: Schema.Literal(secretId),
            replication: previewRegionalReplication,
          });
          const secretProps = Schema.decodeUnknownOption(declaredSecret)(
            declaredProps(secretLogicalId),
            exact
          );
          if (Option.isNone(secretProps)) return unexpected();
          return previewSecretIdentity(
            secretLogicalId,
            secretId,
            yield* ownershipOf(secretLogicalId)
          );
        })
      )
    );
    return [...accounts, ...secrets];
  }
);

/**
 * The create contracts of one PR's five service accounts and its empty
 * database and settings secrets, accounts first in role order. Throws for an
 * invalid PR number or a declaration that no longer matches these contracts.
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
