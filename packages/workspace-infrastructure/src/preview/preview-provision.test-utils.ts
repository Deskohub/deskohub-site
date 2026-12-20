import { expect } from "bun:test";
import { sha256Hex } from "@deskohub/workspace-cloud-run/sha256";
import {
  previewAction as action,
  scope,
} from "./preview-environment.test-utils";

const { observePreviewRollout } = await action("rollout-plan");
const { exactApprovalRow } = await action("approval-record");
const {
  absent,
  branchFor,
  deploymentFor,
  input,
  inventoryOf,
  observation,
  sha,
} = await action("rollout-plan.test-utils");

// Synthetic controller-shaped inputs. Nothing reaches a provider.
export const head = sha("a");
export const writer = "b".repeat(64);
const neonProjectId = "test-sandbox";

export const approvalFor = (pr: number) =>
  exactApprovalRow({
    repository_id: "1015951989",
    pr_number: String(pr),
    head_sha: head,
    head_ref: `feat/pr-${pr}`,
    vercel_deployment_id: deploymentFor(pr),
    neon_project_id: neonProjectId,
    neon_branch_id: branchFor(pr),
  });

export const databaseFor = (pr: number) => ({
  secretId: `${scope(pr).environment_id}-database`,
  version: "4",
  endpoint: writer,
  neonProjectId,
  neonBranchId: branchFor(pr),
});

type Observation = ReturnType<typeof observation>;

export const plan = async (pr: number, observed: Observation) => {
  const result = await observePreviewRollout(
    input(pr, head, inventoryOf(observed))
  );
  expect(result.state).toBe("planned");
  return result;
};

const allAbsent = (entries: Observation["services"]) =>
  Object.fromEntries(Object.keys(entries).map((key) => [key, absent]));

export const emptyObservation = (pr: number, endpoint = writer) => {
  const observed = observation(pr, head, {}, { version: "4", endpoint });
  return {
    ...observed,
    services: allAbsent(observed.services),
    queues: allAbsent(observed.queues),
  };
};

export const prepareCreate = async (
  pr: number,
  observed = emptyObservation(pr)
) => {
  const { rollout, writerEndpoint } = await plan(pr, observed);
  return {
    state: "prepared",
    action: "create",
    approval: approvalFor(pr),
    rollout,
    callback: {
      originDigest: sha256Hex(
        `https://workspace-pr${pr}-${head.slice(0, 6)}.vercel.app`
      ),
    },
    writerEndpoint,
  };
};

// The first secret version, at the writer the first rollout rediscovered.
export const initialPin = (pr: number, writerEndpoint: string) => ({
  ...databaseFor(pr),
  version: "1",
  endpoint: writerEndpoint,
});

export const asJson = <Value>(value: Value) =>
  value === undefined ? value : JSON.parse(JSON.stringify(value));
