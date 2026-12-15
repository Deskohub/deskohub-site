// The service accounts of one PR's on-demand preview environment, as an
// Alchemy declaration for the per-PR stack. Nothing deploys it yet.
//
// Each account sits at the top level of the stack under its exact logical
// ID, in the sandbox project, with the canonical account ID of its role.
// Every name is derived from the Deskohub repository and the PR number
// alone; callers cannot pass one. The accounts carry no keys and no grants.

import * as IAM from "@alchemy.run/gcp/IAM";
import { previewEnvironmentResources } from "@deskohub/workspace-cloud-run/preview-environment";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";

/** Per-PR environments exist for the Deskohub repository alone. */
export const deskohubRepositoryId = 1015951989;

/** Logical IDs of the environment's service accounts, by role. */
export const previewAccountLogicalIds = {
  api: "PreviewEnvironmentAccountApi",
  worker: "PreviewEnvironmentAccountWorker",
  "frontend-invoker": "PreviewEnvironmentAccountFrontendInvoker",
  "tasks-invoker": "PreviewEnvironmentAccountTasksInvoker",
  "scheduler-invoker": "PreviewEnvironmentAccountSchedulerInvoker",
} as const;

/** The roles one PR's environment holds a service account for. */
export type PreviewAccountRole = keyof typeof previewAccountLogicalIds;

/** The account ID of an account email in `project`, or undefined. */
const accountIdOf = (email: string | undefined, project: string) => {
  const [accountId, domain, ...rest] = (email ?? "").split("@");
  return accountId &&
    rest.length === 0 &&
    domain === `${project}.iam.gserviceaccount.com`
    ? accountId
    : undefined;
};

type PreviewResources = ReturnType<typeof previewEnvironmentResources>;

/** Match the exact account outputs before using them in resource-level grants. */
export const previewRuntimeMember = (
  resources: PreviewResources,
  accounts: Readonly<Record<PreviewAccountRole, IAM.ServiceAccount>>,
  role: "api" | "worker"
) =>
  Output.map(accounts[role].email, (email) => {
    if (!email || email !== resources.service_accounts[role]) {
      throw new Error("Unexpected preview runtime account");
    }
    return `serviceAccount:${email}`;
  });

/** Validate the whole contract before registering any accounts. */
export const previewAccountIds = Effect.fn("PreviewEnvironmentAccounts.ids")(
  function* (resources: PreviewResources) {
    const emails: { readonly [role: string]: string | undefined } =
      resources.service_accounts;
    const contractRoles = Object.keys(emails).sort();
    const roles = Object.keys(previewAccountLogicalIds).sort();
    if (
      contractRoles.length !== roles.length ||
      !roles.every((role, index) => contractRoles[index] === role)
    ) {
      return yield* Effect.die(
        "The preview account contract does not match its roles"
      );
    }
    return yield* Effect.all(
      Record.map(previewAccountLogicalIds, (_, role) => {
        const accountId = accountIdOf(emails[role], resources.project);
        return accountId === undefined
          ? Effect.die(
              "The preview account contract does not match its project"
            )
          : Effect.succeed(accountId);
      })
    );
  }
);

/**
 * Declares one PR's service accounts, at the top level of the per-PR stack.
 * The stage must be exactly that PR's environment ID and the stack its
 * environment stack, so one PR's state never records another's accounts. An
 * invalid PR number declares nothing.
 */
export const declarePreviewEnvironmentAccounts = Effect.fn(
  "PreviewEnvironmentAccounts.declare"
)(function* (prNumber: number) {
  const resources = yield* Effect.try(() =>
    previewEnvironmentResources({
      repositoryId: deskohubRepositoryId,
      prNumber,
    })
  ).pipe(Effect.orDie);
  const stage = yield* Alchemy.Stage;
  const stack = yield* Stack;
  if (
    stage !== resources.state.stage ||
    stack.stage !== stage ||
    stack.name !== resources.state.stack
  ) {
    return yield* Effect.die(
      "Preview environment resources require their PR's own stage"
    );
  }

  const accountIds = yield* previewAccountIds(resources);
  const accounts = yield* Effect.all(
    Record.map(previewAccountLogicalIds, (logicalId, role) =>
      IAM.ServiceAccount(logicalId, {
        project: resources.project,
        accountId: accountIds[role],
      })
    )
  );
  return { resources, accounts };
});
