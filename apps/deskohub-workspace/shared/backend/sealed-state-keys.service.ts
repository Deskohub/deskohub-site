import { SealedStateKeys as Keys } from "@deskohub/workspace-backend/shared/sealed-state-keys.service";
import { Effect, Layer } from "effect";
import { SealedStateTokenError } from "./sealed-state-error";

export {
  deriveSealedStateSubkey,
  type SealedStateKey,
  sealedStateKeyIdSchema,
} from "@deskohub/workspace-backend/shared/sealed-state-keys.service";

export class SealedStateKeys extends Keys {
  // Loaded lazily, so importing the capability never validates the
  // environment. An environment that fails validation is an invalid secret,
  // as a ring that fails to parse is.
  static Default = Layer.unwrap(
    Effect.tryPromise({
      try: async () => {
        const { makeSealedStateKeysLayer } = await import(
          "./sealed-state-keys-provider.server"
        );
        return makeSealedStateKeysLayer();
      },
      catch: (cause) =>
        new SealedStateTokenError({
          code: "invalid-secret",
          message: "Workspace sealed state configuration is invalid.",
          cause,
        }),
    })
  );
}
