// Offline desired stack only. Do not apply a partial rollout as an Alchemy
// stack: omitted services would be destroyed.
import * as IAM from "@alchemy.run/gcp/IAM";
import { Service } from "@alchemy.run/gcp/Run/Service";
import {
  previewEnvironmentSecretId,
  previewFrontendGrantLogicalId,
  previewFrontendPrincipal,
  previewServiceAccounts,
  previewServiceInvokerLogicalIds,
  previewServiceLogicalIds,
  sandboxSecretIdFromName,
} from "@deskohub/workspace-cloud-run/preview-environment";
import type { PreviewRole } from "@deskohub/workspace-cloud-run/preview-generation";
import { adopt } from "alchemy/AdoptPolicy";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Record from "effect/Record";
import { declarePreviewEnvironmentDatabase } from "./preview-environment-database";
import type { PreviewQueueMode } from "./preview-environment-queues";
import { previewEnvironmentServiceProps } from "./preview-environment-service-props";
import {
  type PreviewServiceBindings,
  previewEnvironmentTarget,
} from "./preview-environment-target";

/**
 * Declares one PR's services and their grants on top of its database,
 * queues and accounts. No resource is ever adopted, even under an ambient
 * adopt policy such as `--adopt`.
 */
export const declarePreviewEnvironmentServices = Effect.fn(
  "PreviewEnvironmentServices.declare"
)(function* (input: PreviewServiceBindings, mode: PreviewQueueMode) {
  const target = yield* previewEnvironmentTarget(input);
  const frontendPrincipal = yield* Effect.try(() =>
    previewFrontendPrincipal(target.deploymentId)
  ).pipe(Effect.orDie);
  const foundation = yield* declarePreviewEnvironmentDatabase({
    prNumber: Number(target.desired.resources.pr_number),
    mode,
  });
  const { resources, accounts, databaseAccessors } = foundation;
  const secretId = previewEnvironmentSecretId(
    resources.environment_id,
    "database"
  );
  const declared = yield* Effect.all(
    Record.map(
      previewServiceLogicalIds,
      Effect.fn("PreviewEnvironmentServices.service")(function* (
        id: string,
        role: PreviewRole
      ) {
        const { runtime, invoker } = previewServiceAccounts[role];
        const props = previewEnvironmentServiceProps(role, target);
        // The service must follow its own runtime's secret access grant.
        const access = databaseAccessors[runtime];
        const template = Output.map(
          Output.all(accounts[runtime].email, access.name, access.member),
          ([email, name, member]) => {
            if (
              !email ||
              email !== props.template.serviceAccount ||
              sandboxSecretIdFromName(name) !== secretId ||
              member !== `serviceAccount:${email}`
            ) {
              throw new Error("Unexpected preview database access");
            }
            return props.template;
          }
        );
        const service = yield* Service(id, { ...props, template });
        const expected = `projects/${resources.project}/locations/${resources.region}/services/${props.serviceId}`;
        const grant = yield* IAM.Member(previewServiceInvokerLogicalIds[role], {
          kind: "run.service",
          name: Output.map(service.name, (name) => {
            if (name !== expected) {
              throw new Error("Unexpected preview service");
            }
            return name;
          }),
          role: "roles/run.invoker",
          member: Output.map(accounts[invoker].email, (email) => {
            if (!email || email !== resources.service_accounts[invoker]) {
              throw new Error("Unexpected preview invoker");
            }
            return `serviceAccount:${email}`;
          }),
        });
        return {
          service,
          granted: Output.map(grant.name, (name) => {
            if (name !== expected)
              throw new Error("Unexpected preview service grant");
            return name;
          }),
        };
      })
    )
  );
  // Only the checked deployment may act as this PR's frontend invoker. The
  // grant stays while draining, like the invocation grants.
  // Defer this last permission until each service and its invocation grant
  // have finished. A failed worker must leave frontend access closed.
  const grants = Object.values(declared).map(({ granted }) => granted);
  const frontendInvoker = accounts["frontend-invoker"];
  yield* IAM.Member(previewFrontendGrantLogicalId, {
    kind: "iam.serviceAccount",
    name: Output.map(
      Output.all(frontendInvoker.name, frontendInvoker.email, ...grants),
      ([name, email]) => {
        const expected = resources.service_accounts["frontend-invoker"];
        if (
          !email ||
          email !== expected ||
          name !== `projects/${resources.project}/serviceAccounts/${expected}`
        ) {
          throw new Error("Unexpected preview frontend invoker");
        }
        return name;
      }
    ),
    role: "roles/iam.workloadIdentityUser",
    member: frontendPrincipal,
  });
  return {
    ...foundation,
    services: Record.map(declared, ({ service }) => service),
  };
}, adopt(false));
