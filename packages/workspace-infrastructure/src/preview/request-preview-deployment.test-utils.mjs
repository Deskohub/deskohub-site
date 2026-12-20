import { desiredPreviewEnvironment } from "../../../workspace-cloud-run/src/preview-environment.mjs";
import { frontendSandbox, frontendTransport } from "../../../../.github/actions/workspace-backend-preview/deployment-request-controller.test-utils.mjs";
import { repositoryId } from "../../../../.github/actions/workspace-backend-preview/target.mjs";
import { migrationFixture } from "./verify-preview-migration.test-utils.mjs";

export function requestForPush(suite, options, head, number = 1, ledger) {
  const { world } = suite;
  const pr = world.prs.get(number);
  const desired = desiredPreviewEnvironment({
    repository_id: String(repositoryId), pr_number: String(number), head_sha: head, head_ref: pr.head.ref,
  });
  pr.head.sha = head;
  const target = frontendTransport(suite, {
    ...options, env: { ...options.env, HEAD_SHA: head },
  }, desired, ledger);
  for (const deployment of world.deployments.values()) {
    const { gitSource, id, projectId, target: environment, readyState } = deployment;
    if (gitSource.prId !== number) continue;
    deployment.createdAt ??= Date.parse("2026-12-01T00:00:00Z");
    deployment.type ??= "LAMBDAS";
    deployment.meta ??= {
      githubCommitRef: gitSource.ref, githubRepoId: String(repositoryId),
      githubCommitSha: gitSource.sha, githubPrId: String(number),
    };
    const { createdAt, meta } = deployment;
    target.list.push({ uid: id, projectId, target: environment, meta, state: readyState, readyState, createdAt });
  }
  return target;
}

// The original publication remains healthy on A after GitHub has moved to B.
// Neither the integration nor a caller has created B yet.
export async function publishedForPush(head = "b".repeat(40), ledger) {
  const { start, mock, suite, journals } = migrationFixture();
  const first = await start(1);
  const next = requestForPush(suite, first.options, head, 1, ledger);
  return { first, mock, journals, next };
}

export { frontendSandbox };
