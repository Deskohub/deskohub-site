import * as Schema from "effect/Schema";
import {
  previewQueueEnqueuers,
  previewQueueTopics,
  previewServiceAccounts,
} from "./preview-environment.mjs";
import {
  type PreviewEnvironmentProofInput,
  verifyPreviewEnvironmentProof,
} from "./preview-environment-proof";
import type { PreviewRole } from "./preview-generation";
import { previewProofIdentity } from "./preview-proof-target";

/** Where one PR runtime sends a topic's Cloud Tasks, and as whom. */
export interface PreviewTaskDestination {
  readonly projectId: string;
  readonly location: string;
  readonly workerUrl: string;
  readonly invokerServiceAccountEmail: string;
  readonly audience: string;
  readonly queueId: string;
}

// Literal matches only: a boxed string or another object that converts to a
// topic or role never passes, so no later conversion can name another one.
const isQueueTopic = Schema.is(Schema.Literals(previewQueueTopics));
const isRole = Schema.is(
  Schema.Literals([
    "api",
    "tasks-worker",
    "scheduler-worker",
  ] satisfies readonly PreviewRole[])
);

/**
 * A plain copy of the input, reading each caller-supplied field exactly once,
 * so a getter or a later change cannot make verification and derivation see
 * different values.
 */
const snapshot = (
  input: PreviewEnvironmentProofInput
): PreviewEnvironmentProofInput => {
  const { expected, role, env, databaseUrl } = input;
  const target = Object.freeze({
    prNumber: expected.prNumber,
    headRef: expected.headRef,
    commitSha: expected.commitSha,
    deploymentId: expected.deploymentId,
    neonBranchId: expected.neonBranchId,
    databaseEndpoint: expected.databaseEndpoint,
  });
  return Object.freeze({
    expected: target,
    role,
    env: Object.freeze(Object.fromEntries(Object.entries(env))),
    databaseUrl,
  });
};

/** Verify once at startup. Only the PR's permitted topics can resolve a destination. */
export const previewTaskRouting = (
  input: PreviewEnvironmentProofInput
): ((topic: string) => PreviewTaskDestination | undefined) | undefined => {
  try {
    const proofInput = snapshot(input);
    const { expected, role } = proofInput;
    if (!isRole(role)) return undefined;
    const runtime = previewServiceAccounts[role].runtime;
    const verified = verifyPreviewEnvironmentProof(proofInput);
    if (!verified) return undefined;
    const identity = previewProofIdentity(expected);
    if (
      !identity ||
      identity.generation !== verified.generation ||
      identity.desired.version.head_sha !== verified.commitSha
    ) {
      return undefined;
    }
    const { resources } = identity.desired;
    return (topic) => {
      if (
        !isQueueTopic(topic) ||
        !previewQueueEnqueuers[topic].includes(runtime)
      )
        return undefined;
      return Object.freeze({
        projectId: resources.project,
        location: resources.region,
        workerUrl: identity.workerOrigin,
        invokerServiceAccountEmail: resources.service_accounts["tasks-invoker"],
        audience: resources.service_origins["tasks-worker"],
        queueId: resources.queues[topic],
      });
    };
  } catch {
    return undefined;
  }
};
