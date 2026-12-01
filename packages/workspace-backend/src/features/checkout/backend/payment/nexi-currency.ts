import { Effect } from "effect";
import { deploymentStageConfig } from "../../../../shared/deployment/deployment-stage.config";
import { readEnvSchema } from "../../../../shared/env/env-schema-config";
import { nexiEnvSchema } from "../../../../shared/env/workspace-env.schema";

/**
 * The currency a Nexi sandbox checkout charges in place of the order's, set
 * by `NEXI_CHECKOUT_CURRENCY_OVERRIDE` outside production.
 */
export const nexiCurrencyOverride = Effect.gen(function* () {
  if ((yield* deploymentStageConfig) === "production") return undefined;
  const env = yield* readEnvSchema(nexiEnvSchema);
  if (new URL(env.NEXI_API_ORIGIN).hostname !== "xpaysandbox.nexigroup.com") {
    return undefined;
  }
  return env.NEXI_CHECKOUT_CURRENCY_OVERRIDE;
}).pipe(Effect.orDie);
