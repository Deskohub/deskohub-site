import { exchangePreviewFrontendProbe } from "@deskohub/workspace-cloud-run/preview-probe-exchange";
import * as Effect from "effect/Effect";
import { previewProbeBinding } from "./preview-environment-target";

// Only protected main combines the prepared controller snapshot with the
// independent version pin. The transport receives a GET, never the binding.
export const probePreparedPreview = (
  input: Parameters<typeof previewProbeBinding>[0],
  send: Parameters<typeof exchangePreviewFrontendProbe>[1]
) =>
  Effect.runPromise(
    previewProbeBinding(input).pipe(
      Effect.flatMap((binding) => exchangePreviewFrontendProbe(binding, send)),
      Effect.map((proof) => proof.generation),
      Effect.orElseSucceed(() => undefined)
    )
  );
