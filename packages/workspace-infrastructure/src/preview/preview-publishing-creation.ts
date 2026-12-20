// The first queue grants extend this operation's just-confirmed services.
// No existing cloud resource may be rewritten or adopted.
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
  type PreviewPublishingRequest,
  previewPublishingProvider,
} from "./preview-publishing-provider";
import { makePreviewPublishingState } from "./preview-publishing-state";
import { applyPreviewServices } from "./preview-service-deploy";

interface InitialPublishers
  extends Omit<PreviewPublishingRequest, "prNumber" | "authorize"> {
  readonly authorize: PendingWritePermission<
    PreviewPublishingRequest["authorize"]
  >;
  readonly prepared: PreviewProvisionPreparation;
  readonly database: PreviewDatabasePin;
  readonly generations: Readonly<Record<string, string>>;
}

const deploy = Effect.fn("CreateInitialPublishers")(function* ({
  prepared,
  database,
  generations,
  queuePolicies,
  accessToken,
  request,
  authorize,
}: InitialPublishers) {
  const { desired, bindings } = yield* previewInitialServicesTarget(
    prepared,
    database
  );
  const prNumber = Number(desired.resources.pr_number);
  const stack = previewStack(prNumber);
  const scope = { prNumber, accessToken, request };
  const state = yield* makePreviewPublishingState({ ...scope, generations });
  const held = yield* pendingWrite(state);
  const provider = previewPublishingProvider({
    ...scope,
    queuePolicies,
    authorize: async (id, progress) =>
      (await authorize(id, progress, () => held(id))) === true && held(id),
  });
  if (!provider) return;
  const applied = yield* applyPreviewServices({
    bindings,
    stack,
    mode: "publishing",
    planned: provider.planned,
    state,
    accessToken,
    fetch: provider.fetch,
  });
  if (!applied) return;
  const rows = state.confirmed();
  const policies = provider.confirmed();
  return rows && policies
    ? Object.freeze({ generations: rows, queuePolicies: policies })
    : undefined;
});

export const createInitialPublishers = (input: InitialPublishers) =>
  runPreviewDeploy(deploy(input));
