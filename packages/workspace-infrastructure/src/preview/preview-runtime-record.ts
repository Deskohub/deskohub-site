import { encodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import * as Effect from "effect/Effect";
import {
  previewInitialProbeBinding,
  previewUpdatedProbeBinding,
} from "./preview-environment-target";

// Only the controller has both the approved rollout and its separately
// verified frontend origin. No branch setting, runtime value or event may
// supply a missing field. These bytes cannot establish their own provenance.
const runtimeRecord = (
  checked: ReturnType<typeof previewInitialProbeBinding>
) =>
  Effect.runPromise(
    checked.pipe(
      Effect.map(({ expected, deploymentOrigin }) =>
        encodePreviewEnvironmentBinding({
          expected,
          deployment: { id: expected.deploymentId, origin: deploymentOrigin },
        })
      ),
      Effect.orElseSucceed(() => undefined)
    )
  );

export const initialRuntimeRecord = (
  ...args: Parameters<typeof previewInitialProbeBinding>
) => runtimeRecord(previewInitialProbeBinding(...args));

export const updatedRuntimeRecord = (
  ...args: Parameters<typeof previewUpdatedProbeBinding>
) => runtimeRecord(previewUpdatedProbeBinding(...args));
