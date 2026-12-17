import { exchangePreviewFrontendProbe } from "@deskohub/workspace-cloud-run/preview-probe-exchange";
import * as Effect from "effect/Effect";
import {
  type PreviewDatabasePin,
  type PreviewProvisionPreparation,
  previewInitialProbeBinding,
  previewProbeBinding,
  previewUpdatedProbeBinding,
} from "./preview-environment-target";

type FrontendSend = Parameters<typeof exchangePreviewFrontendProbe>[1];

// The transport receives a GET, never the binding. Any refusal, transport or
// proof failure resolves to `undefined` without detail.
const probedGeneration = <E>(
  binding: Effect.Effect<Parameters<typeof exchangePreviewFrontendProbe>[0], E>,
  send: FrontendSend
) =>
  Effect.runPromise(
    binding.pipe(
      Effect.flatMap((bound) => exchangePreviewFrontendProbe(bound, send)),
      Effect.map((proof) => proof.generation),
      Effect.orElseSucceed(() => undefined)
    )
  );

// Only protected main combines the prepared controller snapshot with the
// independent version pin.
export const probePreparedPreview = (
  input: Parameters<typeof previewProbeBinding>[0],
  send: FrontendSend
) => probedGeneration(previewProbeBinding(input), send);

/**
 * Probes a first rollout once its services are read back, while queue
 * publishing is still disabled: the controller's prepared `create`, the
 * independent version `1` database pin and the separately verified origin of
 * the PR's approved frontend deployment. Resolves to the proven generation,
 * or `undefined`. The caller owns every recheck before and after the probe.
 */
export const probeInitialPreview = (
  prepared: PreviewProvisionPreparation,
  database: PreviewDatabasePin,
  deploymentOrigin: string,
  send: FrontendSend
) =>
  probedGeneration(
    previewInitialProbeBinding(prepared, database, deploymentOrigin),
    send
  );

/** The transport sees the protected frontend GET and no other input. */
export const probeUpdatedPreview = (
  bindings: Parameters<typeof previewUpdatedProbeBinding>[0],
  deploymentOrigin: string,
  send: FrontendSend
) =>
  probedGeneration(
    previewUpdatedProbeBinding(bindings, deploymentOrigin),
    send
  );
