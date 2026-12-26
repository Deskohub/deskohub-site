import {
  previewDeploymentSecret,
  previewRecordStack,
} from "@deskohub/workspace-cloud-run/preview-environment";
import { scope } from "./preview-environment.test-utils";

export const syntheticDeploymentId = "dpl_Synthetic1878";
export const incomingDeploymentId = "dpl_Synthetic1879";

export const identityOf = (prNumber: number, deploymentId: string) =>
  previewDeploymentSecret(scope(prNumber).environment_id, deploymentId);

export const ownStack = (
  prNumber: number,
  stage = scope(prNumber).environment_id
) => ({ name: previewRecordStack, stage });

/** Simulated outputs of one deployment's secret and its reader grants. */
interface DeploymentOutput {
  readonly name: string;
  readonly role?: string;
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
  const reader = (account: "api" | "worker") => ({
    name: identity.name,
    role: "roles/secretmanager.secretAccessor",
    member: `serviceAccount:${env.service_accounts[account]}`,
  });
  return {
    [identity.logicalIds.secret]: { name: identity.name },
    [identity.logicalIds.api]: reader("api"),
    [identity.logicalIds.worker]: reader("worker"),
  };
};
