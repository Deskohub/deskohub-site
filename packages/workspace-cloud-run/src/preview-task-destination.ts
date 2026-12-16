import * as Schema from "effect/Schema";
import {
  previewQueueEnqueuers,
  previewQueueTopics,
  previewServiceAccounts,
} from "./preview-environment.mjs";
import {
  type PreviewEnvironmentProofInput,
  verifyPreviewRuntime,
} from "./preview-environment-proof";
import type { PreviewRole } from "./preview-generation";

/** Where one PR runtime sends a topic's Cloud Tasks, and as whom. */
export interface PreviewTaskDestination {
  readonly projectId: string;
  readonly location: string;
  readonly workerUrl: string;
  readonly invokerServiceAccountEmail: string;
  readonly audience: string;
  readonly previewGeneration: string;
  readonly queueId: string;
}

// Literal matches only: a boxed string or another object that converts to a
// topic or role never passes, so no later conversion can name another one.
export const isPreviewTaskTopic = Schema.is(
  Schema.Literals(previewQueueTopics)
);
const isRole = Schema.is(
  Schema.Literals([
    "api",
    "tasks-worker",
    "scheduler-worker",
  ] satisfies readonly PreviewRole[])
);

/** Verify once at startup. Only the PR's permitted topics can resolve a destination. */
export const previewTaskRouting = (
  input: PreviewEnvironmentProofInput
): ((topic: string) => PreviewTaskDestination | undefined) | undefined => {
  try {
    const { role, expected, env, databaseUrl } = input;
    if (!isRole(role)) return undefined;
    const runtime = previewServiceAccounts[role].runtime;
    const verified = verifyPreviewRuntime({
      role,
      expected,
      env: { ...env },
      databaseUrl,
    });
    if (!verified) return undefined;
    const { resources, workerOrigin, proof } = verified;
    return (topic) => {
      if (
        !isPreviewTaskTopic(topic) ||
        !previewQueueEnqueuers[topic].includes(runtime)
      )
        return undefined;
      return Object.freeze({
        projectId: resources.project,
        location: resources.region,
        workerUrl: workerOrigin,
        invokerServiceAccountEmail: resources.service_accounts["tasks-invoker"],
        audience: resources.service_origins["tasks-worker"],
        previewGeneration: proof.generation,
        queueId: resources.queues[topic],
      });
    };
  } catch {
    return undefined;
  }
};
