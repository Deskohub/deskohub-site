import { Effect, Schema } from "effect";
import type { UpgradeRequired } from "./app-version";
import type { NativeUpdateOffer } from "./native-release";
import {
  type OtaUpdateSource,
  type ReadyUpdate,
  readyUpdateFromFetch,
} from "./ota-update";

export class UpdateUnavailable extends Schema.TaggedError<UpdateUnavailable>()(
  "UpdateUnavailable",
  {}
) {}

/** Escalate only a successful check with no suitable JS bundle. A transient
 * failure is retryable on the current runtime. */
export const requiredBundle = Effect.fn("requiredBundle")(function* (
  updates: OtaUpdateSource,
  ready: ReadyUpdate | undefined
) {
  if (ready?.kind === "update") return ready;
  const check = yield* Effect.tryPromise(() => updates.checkForUpdateAsync());
  if (!check.isAvailable) return;
  const fetched = yield* Effect.tryPromise(() => updates.fetchUpdateAsync());
  const bundle = readyUpdateFromFetch(fetched);
  return bundle?.kind === "update" ? bundle : undefined;
}, Effect.timeout("30 seconds"));

export function canInstall(
  offer: NativeUpdateOffer,
  requirement: UpgradeRequired | undefined
) {
  return (
    requirement?.reason !== "js" &&
    offer.versionCode >= (requirement?.minSupportedVersionCode ?? 0)
  );
}
