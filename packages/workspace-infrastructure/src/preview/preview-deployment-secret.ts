// The runtime secret of one Vercel deployment of one PR's on-demand preview
// environment, as an Alchemy declaration for the per-PR stack. Only offline
// tests apply it.
//
// The stack declares the secret container alone: no version, payload,
// database URL, controller signer or frontend origin passes through it. The
// secret and its grants sit at the top level of the PR's stack under logical
// IDs derived from the deployment, at the secret ID derived from the PR's
// environment ID and the deployment, replicated only in the environment's
// region. Each phase adds access on this secret alone: `empty` grants
// nothing, `services` lets the PR's API and worker runtimes read it, and
// `frontend` also lets exactly that deployment's federated principal read it.

import { isDeepStrictEqual } from "node:util";
import * as IAM from "@alchemy.run/gcp/IAM";
import { Secret } from "@alchemy.run/gcp/SecretManager";
import {
  previewAccountLogicalIds,
  previewDeploymentSecret,
  previewEnvironmentResources,
  previewEnvironmentState,
  previewFrontendPool,
  previewFrontendProvider,
  sandboxSecretIdFromName,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { deskohubRepositoryId } from "@deskohub/workspace-cloud-run/preview-proof-target";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as Output from "alchemy/Output";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";

import type { declarePreviewEnvironmentAccounts } from "./preview-environment-accounts";

/** How much access one deployment's runtime secret grants. */
export type PreviewDeploymentSecretPhase = "empty" | "services" | "frontend";

const phases: ReadonlyArray<PreviewDeploymentSecretPhase> = [
  "empty",
  "services",
  "frontend",
];

/** The accounts and names `declarePreviewEnvironmentAccounts` declared. */
export type PreviewDeploymentSecretFoundation = Pick<
  Effect.Success<ReturnType<typeof declarePreviewEnvironmentAccounts>>,
  "resources" | "accounts"
>;

type PreviewResources = PreviewDeploymentSecretFoundation["resources"];
type PreviewAccounts = PreviewDeploymentSecretFoundation["accounts"];
type PreviewReader = "api" | "worker";

const accessorRole = "roles/secretmanager.secretAccessor";
const accountType = "GCP.IAM.ServiceAccount";

const refuse = (message: string) => Effect.die(new Error(message));

/** True when `resources` are exactly the Deskohub PR's canonical names. */
const isCanonical = (resources: PreviewResources) => {
  try {
    return isDeepStrictEqual(
      resources,
      previewEnvironmentResources({
        repositoryId: deskohubRepositoryId,
        prNumber: resources.pr_number,
      })
    );
  } catch {
    return false;
  }
};

/** True when `accounts` holds exactly the PR's own declared accounts. */
const areCanonicalAccounts = (
  resources: PreviewResources,
  accounts: PreviewAccounts
) =>
  isDeepStrictEqual(
    Object.keys(accounts).sort(),
    Object.keys(previewAccountLogicalIds).sort()
  ) &&
  Record.toEntries(previewAccountLogicalIds).every(([role, logicalId]) => {
    const [accountId, domain, ...rest] =
      resources.service_accounts[role].split("@");
    return Option.exists(
      Record.get(accounts, role),
      (account) =>
        rest.length === 0 &&
        domain === `${resources.project}.iam.gserviceaccount.com` &&
        account.Type === accountType &&
        account.LogicalId === logicalId &&
        account.FQN === logicalId &&
        isDeepStrictEqual(account.Props, {
          project: resources.project,
          accountId,
        })
    );
  });

/** Validate the whole contract before registering anything. */
const checkDeclaration = Effect.fn("PreviewDeploymentSecret.check")(function* (
  { resources, accounts }: PreviewDeploymentSecretFoundation,
  deploymentId: string,
  phase: PreviewDeploymentSecretPhase
) {
  if (!phases.includes(phase)) {
    return yield* refuse("Unknown preview deployment secret phase");
  }
  if (!isCanonical(resources) || !areCanonicalAccounts(resources, accounts)) {
    return yield* refuse(
      "The preview deployment secret requires its PR's own accounts"
    );
  }
  const stage = yield* Alchemy.Stage;
  const stack = yield* Stack;
  if (
    stage !== resources.state.stage ||
    stack.stage !== stage ||
    stack.name !== previewEnvironmentState.stack ||
    stack.name !== resources.state.stack
  ) {
    return yield* refuse(
      "The preview deployment secret requires its PR's own stage"
    );
  }
  const identity = yield* Effect.try(() =>
    previewDeploymentSecret(resources.environment_id, deploymentId)
  ).pipe(Effect.orDie);
  if (
    !previewFrontendProvider.startsWith(`${previewFrontendPool}/providers/`) ||
    identity.principal !==
      `principal://iam.googleapis.com/${previewFrontendPool}/subject/${deploymentId}`
  ) {
    return yield* refuse("Unexpected preview deployment principal");
  }
  return { resources, accounts, identity };
});

/**
 * Declares the runtime secret of one Vercel deployment of one PR, and the
 * access its phase grants, on the accounts `declarePreviewEnvironmentAccounts`
 * declared in the same stack. Validates the accounts, the stage, the
 * deployment ID and the phase before registering anything. Neither the secret
 * nor any grant is ever adopted, even under an ambient adopt policy such as
 * `--adopt`.
 */
export const declarePreviewDeploymentSecret = Effect.fn(
  "PreviewDeploymentSecret.declare"
)(function* (
  foundation: PreviewDeploymentSecretFoundation,
  deploymentId: string,
  phase: PreviewDeploymentSecretPhase
) {
  const { resources, accounts, identity } = yield* checkDeclaration(
    foundation,
    deploymentId,
    phase
  );
  const { logicalIds } = identity;

  const secret = yield* Secret(logicalIds.secret, {
    secretId: identity.secretId,
    replication: {
      userManaged: { replicas: [{ location: resources.region }] },
    },
  });
  // Never grant access on a secret other than this deployment's own.
  const isOwnSecret = (name: string) =>
    sandboxSecretIdFromName(name) === identity.secretId;
  const secretName = Output.map(secret.name, (name) => {
    if (!isOwnSecret(name)) {
      throw new Error("Unexpected preview deployment secret");
    }
    return name;
  });
  if (phase === "empty") {
    return { secret, accessors: {}, identity };
  }

  const readerMember = (reader: PreviewReader) => {
    const account = accounts[reader];
    const email = resources.service_accounts[reader];
    return Output.map(
      Output.all(account.name, account.email),
      ([accountName, accountEmail]) => {
        if (
          accountEmail !== email ||
          accountName !==
            `projects/${resources.project}/serviceAccounts/${email}`
        ) {
          throw new Error("Unexpected preview runtime account");
        }
        return `serviceAccount:${email}`;
      }
    );
  };
  const readerGrant = (reader: PreviewReader) =>
    IAM.Member(logicalIds[reader], {
      kind: "secretmanager.secret",
      name: secretName,
      role: accessorRole,
      member: readerMember(reader),
    });
  const readerGrants = yield* Effect.all({
    api: readerGrant("api"),
    worker: readerGrant("worker"),
  });
  if (phase === "services") {
    return { secret, accessors: readerGrants, identity };
  }

  // Admit the deployment last, once both runtimes can read the secret.
  const frontendGrant = yield* IAM.Member(logicalIds.frontend, {
    kind: "secretmanager.secret",
    name: Output.map(
      Output.all(
        secretName,
        readerGrants.api.name,
        readerGrants.api.member,
        readerGrants.worker.name,
        readerGrants.worker.member
      ),
      ([name, apiName, apiMember, workerName, workerMember]) => {
        if (
          !isOwnSecret(apiName) ||
          !isOwnSecret(workerName) ||
          apiMember !== `serviceAccount:${resources.service_accounts.api}` ||
          workerMember !== `serviceAccount:${resources.service_accounts.worker}`
        ) {
          throw new Error("Unexpected preview deployment reader");
        }
        return name;
      }
    ),
    role: accessorRole,
    member: identity.principal,
  });
  return {
    secret,
    accessors: { ...readerGrants, frontend: frontendGrant },
    identity,
  };
}, adopt(false));
