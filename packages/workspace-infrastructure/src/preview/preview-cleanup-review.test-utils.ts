import { expect } from "bun:test";
import { previewAction } from "./preview-environment.test-utils";
import type { TransportCall } from "./preview-review-observations.test-utils";

const { inspectPreviewCleanupStep } = await previewAction(
  "inspect-cleanup-step"
);
const { inspectPreviewDeliveryStep } = await previewAction(
  "inspect-delivery-step"
);
const {
  assertSafeCleanupStepOutput,
  deploymentStepReaderInput,
  registryStepReaderInput,
  releaseStepReaderInput,
} = await import(
  new URL("./inspect-cleanup-step.test-utils.mjs", import.meta.url).href
);
const { deliveryStepReaderInput, assertSafeDeliveryStepOutput } = await import(
  new URL("./inspect-delivery-step.test-utils.mjs", import.meta.url).href
);
const { observeClosureTransport, observeTransport } = await import(
  new URL("./preview-review.test-utils.mjs", import.meta.url).href
);

type CleanupSource = {
  request: (target: string, init?: RequestInit) => Promise<Response>;
  verifyPublishersStopped: (
    permission: Record<string, string>
  ) => Promise<boolean>;
  verifyRegistryUnused?: (
    permission: Record<string, string>
  ) => Promise<boolean>;
  verifyFrontendUnused?: (
    permission: Record<string, string>
  ) => Promise<boolean>;
  readBranchSettings?: (target: Record<string, string>) => Promise<unknown>;
  verifyExternalCleanup?: (
    permission: Record<string, string>
  ) => Promise<boolean>;
};

// Keep the read profile independent of the operation being observed. Only
// frontend retirement and final release need to contact Vercel.
const cleanupInspection =
  (phase: "delivery" | "registry" | "deployments" | "release") =>
  async (
    source: CleanupSource,
    onRead?: (call: TransportCall) => Response | undefined
  ) => {
    const watch =
      phase === "delivery" || phase === "registry"
        ? observeClosureTransport
        : observeTransport;
    const transport = watch(source.request, onRead);
    const pick = {
      delivery: deliveryStepReaderInput,
      registry: registryStepReaderInput,
      deployments: deploymentStepReaderInput,
      release: releaseStepReaderInput,
    }[phase];
    const input = pick(source, { request: transport.request });
    const result = await (phase === "delivery"
      ? inspectPreviewDeliveryStep(input)
      : inspectPreviewCleanupStep(input));
    if (phase === "delivery") assertSafeDeliveryStepOutput(result);
    else assertSafeCleanupStepOutput(result);
    expect(transport.writes).toBeEmpty();
    return { result, transport };
  };

export const inspectDeliveryReadOnly = cleanupInspection("delivery");
export const inspectRegistryReadOnly = cleanupInspection("registry");
export const inspectDeploymentsReadOnly = cleanupInspection("deployments");
export const inspectReleaseReadOnly = cleanupInspection("release");
