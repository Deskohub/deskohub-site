import type { DeploymentStage } from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import { Effect } from "effect";
import { configurationSourceError } from "../../../shared/env/inherited-configuration";
import { onPreviewCustomerApi } from "../../../shared/preview-external-providers";
import { previewHostConfiguration } from "../../../shared/preview-host-configuration";

// Better Auth runs both sign-in callbacks after leaving the request fiber.
// A partial preview installation must never acquire ordinary providers.
export const onSignInHost =
  (stage: DeploymentStage) =>
  <A, E, R>(action: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const services = yield* Effect.context<never>();
      if (!previewHostConfiguration(services)) return yield* action;
      if (stage !== "preview") {
        return yield* Effect.fail(
          configurationSourceError(
            "An installed preview API requires the preview deployment stage."
          )
        );
      }
      return yield* onPreviewCustomerApi(action);
    });
