import * as Effect from "effect/Effect";
import type { PreviewServiceBindings } from "./preview-environment-target";
import { previewInitialServices } from "./preview-initial-services";
import {
  initialServiceBindings,
  syntheticReadyService,
} from "./preview-initial-services.test-utils";
import type { PreviewServicePin } from "./preview-service-change-policy";

// Synthetic heads of one PR and the services Cloud Run reports for them.
// Every value is a stub; nothing here reaches Google.

/** One approved head of a PR: its commit, deployment and image. */
export interface SyntheticHead {
  readonly sha: string;
  readonly deploymentId: string;
  readonly imageDigest: string;
}

/** The head of the PR's first rollout, as the initial bindings carry it. */
export const firstHead = (prNumber: number): SyntheticHead => {
  const { approval, rollout } = initialServiceBindings(prNumber);
  return {
    sha: approval.head_sha,
    deploymentId: approval.vercel_deployment_id,
    imageDigest: rollout.image_digest,
  };
};

/** A later approved head of the PR. */
export const nextHead = (prNumber: number): SyntheticHead => ({
  sha: "b".repeat(40),
  deploymentId: `dpl_pr${prNumber}next`,
  imageDigest: `sha256:${"e".repeat(64)}`,
});

/** One PR's approved bindings at `head`, pinning database version 1. */
export const serviceBindingsAt = (
  prNumber: number,
  head: SyntheticHead
): PreviewServiceBindings => {
  const bindings = initialServiceBindings(prNumber);
  const repository = bindings.rollout.image.slice(
    0,
    bindings.rollout.image.indexOf("@")
  );
  return {
    ...bindings,
    approval: {
      ...bindings.approval,
      head_sha: head.sha,
      vercel_deployment_id: head.deploymentId,
    },
    rollout: {
      ...bindings.rollout,
      head_sha: head.sha,
      deployment_id: head.deploymentId,
      image_digest: head.imageDigest,
      image: `${repository}@${head.imageDigest}`,
    },
  };
};

/** The live state the update starts from: a service after its create. */
export const syntheticPin = (prNumber: number): PreviewServicePin => ({
  uid: "6f1c2a9e-3b4d-4e5f-8a6b-7c8d9e0f1a2b",
  createTime: "2026-12-16T09:14:42.518392741Z",
  generation: "1",
  etag: `"CJr5_8sGEJiS4u0B/pr${prNumber}"`,
});

/**
 * Cloud Run's v2 answer for the `role` service, ready on `head` with all
 * traffic, at the stored state `pin` names.
 */
export const syntheticServiceAt = async (
  prNumber: number,
  head: SyntheticHead,
  index: number,
  pin: PreviewServicePin
) => {
  const services = await Effect.runPromise(
    previewInitialServices(serviceBindingsAt(prNumber, head))
  );
  const service = services[index];
  if (service === undefined) throw new Error("expected a service");
  return {
    ...syntheticReadyService(service),
    uid: pin.uid,
    createTime: pin.createTime,
    generation: pin.generation,
    observedGeneration: pin.generation,
    etag: pin.etag,
  };
};
