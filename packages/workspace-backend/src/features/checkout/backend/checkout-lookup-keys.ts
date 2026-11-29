import { createHmac } from "node:crypto";
import { checkoutSessionKeySchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { Effect, Redacted } from "effect";
import {
  deriveSealedStateSubkey,
  type SealedStateKey,
  SealedStateKeys,
} from "../../../shared/sealed-state-keys.service";

/**
 * Persisted one-way lookup keys for one checkout identifier.
 *
 * New rows store `current`, in the format selected by
 * {@link storedLookupKeyFormat}. `accepted` starts with `current` and contains
 * both formats: every configured key's key-ID-prefixed derivation, so adding a
 * new active key or retiring an unused one never orphans a checkout in flight,
 * and the ring-keyed derivation, which only matches while the configured key
 * ring is unchanged since the row was written.
 */
export interface CheckoutLookupKeys<Key extends string> {
  readonly current: Key;
  readonly accepted: readonly [Key, ...Key[]];
}

export const deriveCheckoutSessionKeys = Effect.fn(
  "checkoutLookupKeys.deriveSessionKeys"
)((checkoutSessionId: string) =>
  deriveCheckoutLookupKeys({ checkoutSessionId }, checkoutSessionKeySchema.make)
);

/**
 * Lookup-key formats a row can store.
 *
 * - `ring-keyed`: unprefixed hex HMAC keyed by the whole configured
 *   `CHECKOUT_PAY_STATE_KEYS` string. Every worker before keyed lookup keys
 *   writes and reads only this format, without the draft-creation lock.
 * - `key-id-prefixed`: `<kid>:<hex HMAC>` keyed by an HKDF subkey of the active
 *   Pay-state key. It survives key-ring rotation.
 */
type LookupKeyFormat = "ring-keyed" | "key-id-prefixed";

/**
 * Format stored on new rows. Lookups always accept both formats.
 *
 * The write format changes in two separate deployments because Vercel keeps
 * serving in-flight requests on the previous deployment:
 *
 * 1. `ring-keyed`: earlier workers neither read prefixed keys nor take the
 *    draft-creation lock, so new rows kept their format and the two versions
 *    still collided on the stored-key unique indexes.
 * 2. `key-id-prefixed` (this value): only after step 1 is the sole deployment
 *    serving traffic. Both versions then take the lock and read both formats.
 *
 * Rotate `CHECKOUT_PAY_STATE_KEYS` only after step 2 is the sole deployment
 * serving traffic and no `held` row or row with `pending` payment still
 * stores a ring-keyed key.
 */
const storedLookupKeyFormat: LookupKeyFormat = "key-id-prefixed";

const lookupKeyDerivationInfo = "deskohub-workspace/checkout-lookup-key";

export const deriveCheckoutLookupKeys = <Payload, Key extends string>(
  payload: Payload,
  toKey: (value: string) => Key
) =>
  SealedStateKeys.pipe(
    Effect.map(({ configured, ring: [activeKey, ...otherKeys] }) => {
      const deriveKeyIdPrefixed = (key: SealedStateKey) =>
        toKey(`${key.kid}:${signLookupKey(deriveLookupSecret(key), payload)}`);
      const activeKeyIdPrefixed = deriveKeyIdPrefixed(activeKey);
      const ringKeyed = toKey(
        signLookupKey(Redacted.value(configured), payload)
      );
      const current = {
        "ring-keyed": ringKeyed,
        "key-id-prefixed": activeKeyIdPrefixed,
      }[storedLookupKeyFormat];
      const lookupKeys: CheckoutLookupKeys<Key> = {
        current,
        accepted: [
          current,
          ...[
            activeKeyIdPrefixed,
            ...otherKeys.map(deriveKeyIdPrefixed),
            ringKeyed,
          ].filter((key) => key !== current),
        ],
      };
      return lookupKeys;
    })
  );

// Separates lookup-key HMACs from the same key's Pay-state encryption use.
const deriveLookupSecret = (key: SealedStateKey) =>
  deriveSealedStateSubkey(key, lookupKeyDerivationInfo);

const signLookupKey = <Payload>(secret: Buffer | string, payload: Payload) =>
  createHmac("sha256", secret).update(JSON.stringify(payload)).digest("hex");
