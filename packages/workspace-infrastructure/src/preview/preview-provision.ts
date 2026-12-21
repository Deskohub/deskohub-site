// Registers the per-PR stack a protected controller prepared for
// provisioning, in memory only. It plans, applies and reads nothing, holds no
// provider, credentials or state, and grants no write authority.
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import {
  registerStackDeclaration,
  type StackRegistration,
} from "../stack-registration";
import { declarePreviewEnvironmentDatabase } from "./preview-environment-database";
import { declarePreviewEnvironmentServices } from "./preview-environment-services";
import {
  type PreviewDatabasePin,
  type PreviewProvisionPreparation,
  previewInitialServicesTarget,
  previewProvisionTarget,
} from "./preview-environment-target";

export interface PreviewProvisionRegistration {
  readonly action: "create" | "update";
  readonly resources: StackRegistration;
}

// A first rollout registers the empty foundation without publishers: the
// accounts, queues, access grants and empty database and settings secret
// containers. An update registers the complete publishing stack at the new
// image.
const provisionDeclaration = (
  target: Effect.Success<ReturnType<typeof previewProvisionTarget>>
) =>
  target.action === "create"
    ? declarePreviewEnvironmentDatabase({
        prNumber: Number(target.desired.resources.pr_number),
        mode: "draining",
      })
    : declarePreviewEnvironmentServices(target.bindings, "publishing");

/**
 * Registers the actual declarations for a controller's `prepared` provision
 * (`create`, or `update` with the independently supplied database pin) into
 * a fresh stack bound to the PR's own stack name and stage. Resolves to
 * `undefined` on any refusal, before registering anything. The returned
 * registration is for offline checks only, never evidence for a writer.
 */
export const registerPreviewProvision = async (
  prepared: PreviewProvisionPreparation,
  database?: PreviewDatabasePin
): Promise<PreviewProvisionRegistration | undefined> => {
  const checked = await Effect.runPromiseExit(
    previewProvisionTarget(prepared, database)
  );
  if (Exit.isFailure(checked)) return undefined;
  const target = checked.value;
  const { stack: name, stage } = target.desired.resources.state;
  const { exit, resources } = await registerStackDeclaration(
    provisionDeclaration(target).pipe(
      Effect.provideService(Alchemy.Stage, stage)
    ),
    { name, stage }
  );
  return Exit.isSuccess(exit)
    ? { action: target.action, resources }
    : undefined;
};

/**
 * Registers the draining services of a controller's `prepared` first rollout
 * at the independently supplied initial database pin (version `1`) into a
 * fresh stack bound to the PR's own stack name and stage: every service at
 * the digest-pinned image, with no direct enqueuer and no secret version.
 * Resolves to `undefined` on any refusal, before registering anything. The
 * registration is for offline checks only, never evidence for a writer, and
 * says nothing about readiness.
 */
export const registerInitialPreviewServices = async (
  prepared: PreviewProvisionPreparation,
  database: PreviewDatabasePin
): Promise<StackRegistration | undefined> => {
  const checked = await Effect.runPromiseExit(
    previewInitialServicesTarget(prepared, database)
  );
  if (Exit.isFailure(checked)) return undefined;
  const { desired, bindings } = checked.value;
  const { stack: name, stage } = desired.resources.state;
  const { exit, resources } = await registerStackDeclaration(
    declarePreviewEnvironmentServices(bindings, "draining").pipe(
      Effect.provideService(Alchemy.Stage, stage)
    ),
    { name, stage }
  );
  return Exit.isSuccess(exit) ? resources : undefined;
};
