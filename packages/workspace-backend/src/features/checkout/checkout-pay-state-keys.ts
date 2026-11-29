import { Config, Effect, Layer, Redacted } from "effect";
import { SealedStateKeys } from "../../shared/sealed-state-keys.service";

/** The checkout key ring that seals Pay states, read from `CHECKOUT_PAY_STATE_KEYS`. */
export const checkoutPayStateKeys = Layer.unwrap(
  Config.Redacted("CHECKOUT_PAY_STATE_KEYS").pipe(
    Effect.map((keyRing) =>
      SealedStateKeys.fromConfiguration(Redacted.value(keyRing))
    )
  )
);
