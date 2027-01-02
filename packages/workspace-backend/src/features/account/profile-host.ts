import {
  RequireAccountPageHost,
  RequireAvatarHost,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { inheritedConfiguration } from "../../shared/env/inherited-configuration";
import { onPreviewCustomerApi } from "../../shared/preview-external-providers";
import { previewHostConfiguration } from "../../shared/preview-host-configuration";
import { orAccountAccessRefused } from "./account-rpc-handlers";

// A website reads its full account through RPC only when installed. An
// ordinary container can still serve avatars. Either preview marker requires
// a verified API, even when the other marker or the configuration is absent.
const profileHost =
  (ordinary: "allow" | "refuse") =>
  <A, E, R>(call: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      if (
        ordinary === "allow" &&
        previewHostConfiguration(yield* Effect.context<never>()) === undefined
      )
        return yield* call;

      const configuration = yield* onPreviewCustomerApi(
        inheritedConfiguration
      ).pipe(orAccountAccessRefused);
      return yield* call.pipe(Effect.provide(configuration));
    });

export const accountPageHost = Layer.succeed(
  RequireAccountPageHost,
  profileHost("refuse")
);
export const avatarHost = Layer.succeed(
  RequireAvatarHost,
  profileHost("allow")
);
