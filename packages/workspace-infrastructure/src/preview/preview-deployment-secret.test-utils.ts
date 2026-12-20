import {
  previewAccountLogicalIds,
  previewDeploymentSecret,
  previewEnvironmentState,
} from "@deskohub/workspace-cloud-run/preview-environment";
import type * as Effect from "effect/Effect";
import { outputsFor, scope } from "./preview-environment.test-utils";
import type { declarePreviewEnvironmentAccounts } from "./preview-environment-accounts";

export type PreviewAccountFoundation = Effect.Success<
  ReturnType<typeof declarePreviewEnvironmentAccounts>
>;

export const syntheticDeploymentId = "dpl_Synthetic1878";

export const identityOf = (prNumber: number, deploymentId: string) =>
  previewDeploymentSecret(scope(prNumber).environment_id, deploymentId);

export const ownStack = (
  prNumber: number,
  stage = scope(prNumber).environment_id
) => ({ name: previewEnvironmentState.stack, stage });

/** The account IDs every declaration registers before its secret. */
export const accountIds = Object.values(previewAccountLogicalIds);

/** Simulated outputs of the accounts, the secret and its reader grants. */
interface DeploymentOutput {
  readonly name: string;
  readonly email?: string;
  readonly member?: string;
}
export type DeploymentOutputs = Readonly<
  Record<string, DeploymentOutput | undefined>
>;

export const deploymentOutputsFor = (
  prNumber: number,
  deploymentId: string
): DeploymentOutputs => {
  const env = scope(prNumber);
  const identity = identityOf(prNumber, deploymentId);
  return {
    ...outputsFor(prNumber),
    [identity.logicalIds.secret]: { name: identity.name },
    [identity.logicalIds.api]: {
      name: identity.name,
      member: `serviceAccount:${env.service_accounts.api}`,
    },
    [identity.logicalIds.worker]: {
      name: identity.name,
      member: `serviceAccount:${env.service_accounts.worker}`,
    },
  };
};
