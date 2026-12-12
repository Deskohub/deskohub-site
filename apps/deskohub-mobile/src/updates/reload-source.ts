import { Effect } from "effect";
import { Asset } from "expo-asset";
import * as Updates from "expo-updates";
import { requirements } from "./app-version";
import { launchRestart } from "./launch-restart";
import { type OtaUpdateReloadSource, sharedOtaRequests } from "./ota-update";

const splash = require("../../assets/images/splash.png");
const localSplash = Effect.tryPromise(() =>
  Asset.fromModule(splash).downloadAsync()
).pipe(
  Effect.map((asset) => asset.localUri ?? undefined),
  Effect.timeout("1 second"),
  Effect.orElseSucceed(() => undefined)
);

export const appRestart: OtaUpdateReloadSource = {
  reloadAsync: (options) =>
    Effect.runPromise(
      localSplash.pipe(
        Effect.flatMap((url) =>
          Effect.tryPromise(() => {
            if (requirements.get()?.reason === "native")
              throw new Error("Native update required");
            return Updates.reloadAsync(
              url
                ? {
                    reloadScreenOptions: {
                      ...options?.reloadScreenOptions,
                      image: { url, width: 200, height: 200, scale: 1 },
                    },
                  }
                : options
            );
          })
        )
      )
    ),
};
export const launchUpdates = {
  ...sharedOtaRequests(Updates),
  isEmbeddedLaunch: Updates.isEmbeddedLaunch,
  ...launchRestart.wrap(appRestart),
};
