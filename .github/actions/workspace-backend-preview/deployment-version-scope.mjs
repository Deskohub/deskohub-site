// Pick a single Secret Manager parent from the approved binding. The Node
// controller and the infrastructure adapter use the same Git branch rules,
// secret identity and version metadata checks.
import {
  previewDeploymentSecret, previewEnvironmentId, previewSandboxRegion,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { verifiedInitialVersion } from "./database-version.mjs";
import { requestableRef } from "./inventory-scope.mjs";
import { repositoryId } from "./target.mjs";

export function deploymentVersionScope({ prNumber, headRef, deploymentId }) {
  if (!requestableRef(headRef)) return;
  const environment = previewEnvironmentId({ repositoryId, prNumber });
  const secret = previewDeploymentSecret(environment, deploymentId);
  const scope = { secretId: secret.secretId, canonical: { resources: { region: previewSandboxRegion } } };
  return Object.freeze({
    url: `https://secretmanager.googleapis.com/v1/${secret.name}`,
    verify(metadata) {
      if (metadata?.name !== secret.version) return;
      const version = verifiedInitialVersion(metadata, scope);
      if (version) return Object.freeze(version);
    },
  });
}
