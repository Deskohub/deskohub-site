// Plan against the generations just confirmed by this invocation. Allow
// the previous resources only as noops and only the seven new resources as
// creates. The state store checks every row update independently.
import * as Effect from "effect/Effect";
import {
  type PendingWritePermission,
  pendingWrite,
  previewStack,
} from "./preview-environment-deploy";
import {
  type PreviewDatabasePin,
  type PreviewProvisionPreparation,
  previewInitialServicesTarget,
} from "./preview-environment-target";
import { runPreviewDeploy } from "./preview-first-deploy";
import {
  previewInitialServiceProvider,
  type ServicePermission,
} from "./preview-initial-service-provider";
import { makePreviewInitialServiceState } from "./preview-initial-service-state";
import type { PreviewProviderInput } from "./preview-provider-http";
import { applyPreviewServices } from "./preview-service-deploy";

interface InitialServices extends Omit<PreviewProviderInput, "prNumber"> {
  readonly prepared: PreviewProvisionPreparation;
  readonly database: PreviewDatabasePin;
  readonly receipt: {
    readonly generations: Readonly<Record<string, string>>;
    readonly identities: Readonly<Record<string, string>>;
  };
  readonly authorize: PendingWritePermission<ServicePermission>;
}

const deploy = Effect.fn("CreateInitialPreviewServices")(function* ({
  prepared,
  database,
  receipt,
  accessToken,
  request,
  authorize,
}: InitialServices) {
  const { desired, bindings } = yield* previewInitialServicesTarget(
    prepared,
    database
  );
  const prNumber = Number(desired.resources.pr_number);
  const stack = previewStack(prNumber);
  const scope = { prNumber, accessToken, request };
  const state = yield* makePreviewInitialServiceState({
    ...scope,
    generations: receipt.generations,
  });
  const held = yield* pendingWrite(state);
  const provider = yield* previewInitialServiceProvider({
    ...scope,
    bindings,
    foundation: receipt.identities,
    authorize: async (id, proof) =>
      (await authorize(id, proof, () => held(id))) === true && held(id),
  });
  if (!provider) return;
  const applied = yield* applyPreviewServices({
    bindings,
    stack,
    mode: "draining",
    state,
    accessToken,
    fetch: provider.fetch,
  });
  if (!applied) return;
  const generations = state.confirmed();
  const evidence = provider.confirmed();
  return generations && evidence
    ? Object.freeze({ ...evidence, generations })
    : undefined;
});

export const createInitialPreviewServices = (input: InitialServices) =>
  runPreviewDeploy(deploy(input));
