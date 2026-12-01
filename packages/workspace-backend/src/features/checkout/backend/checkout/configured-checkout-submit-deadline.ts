import { dotyposApiTimeoutDefaultMilliseconds } from "@deskohub/dotypos";
import { Config, Effect } from "effect";
import { deploymentStageConfig } from "../../../../shared/deployment/deployment-stage.config";
import { getCheckoutSubmitDeadline } from "./checkout-submit-deadline";

/**
 * The pay submit's deadline from this deployment's configured timeouts. A
 * stage it can't read, such as the sandbox, gets the longer non-production
 * budget rather than failing the submit.
 */
export const configuredCheckoutSubmitDeadline = Effect.gen(function* () {
  const stage = yield* deploymentStageConfig.pipe(
    Effect.orElseSucceed(() => "preview" as const)
  );
  const dotyposTimeout = yield* Config.Number("DOTYPOS_API_TIMEOUT").pipe(
    Config.withDefault(dotyposApiTimeoutDefaultMilliseconds)
  );
  return getCheckoutSubmitDeadline(stage, dotyposTimeout);
}).pipe(
  Effect.orElseSucceed(() =>
    getCheckoutSubmitDeadline("preview", dotyposApiTimeoutDefaultMilliseconds)
  )
);
