import { CloudinaryService } from "@deskohub/cloudinary/runtime";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { Config, Context, Effect, Layer, Option } from "effect";
import {
  CustomerAvatarProviderError,
  CustomerAvatarSettings,
  CustomerAvatarUnavailableError,
  destroyAssetById,
  destroyStaging,
  livePublicIdFor,
  resolveCustomerAvatarNamespace,
} from "./customer-avatar-storage";

export { CustomerAvatarProviderError, CustomerAvatarUnavailableError };

/**
 * The container's settings: its stage and the website commit it serves. A
 * preview namespace comes from `WORKSPACE_REVISION_SHA`, or else from
 * `WORKSPACE_PREVIEW_COMMIT_SHA`, the website commit a preview container is
 * bound to; never from the Cloud Run revision, which names no website
 * commit. Without either every avatar mutation fails closed.
 */
export const ContainerCustomerAvatarSettings = Layer.effect(
  CustomerAvatarSettings,
  Effect.map(
    Config.all({
      VERCEL_ENV: Config.String("WORKSPACE_DEPLOYMENT_STAGE"),
      WORKSPACE_REVISION_SHA: Config.option(
        Config.String("WORKSPACE_REVISION_SHA")
      ),
      WORKSPACE_PREVIEW_COMMIT_SHA: Config.option(
        Config.String("WORKSPACE_PREVIEW_COMMIT_SHA")
      ),
    }),
    ({ VERCEL_ENV, WORKSPACE_REVISION_SHA, WORKSPACE_PREVIEW_COMMIT_SHA }) => ({
      namespace: resolveCustomerAvatarNamespace({
        VERCEL_ENV,
        WORKSPACE_REVISION_SHA: Option.getOrUndefined(
          Option.orElse(
            Option.filter(WORKSPACE_REVISION_SHA, (sha) => sha.trim() !== ""),
            () =>
              Option.filter(
                WORKSPACE_PREVIEW_COMMIT_SHA,
                (sha) => sha.trim() !== ""
              )
          )
        ),
      }),
    })
  ).pipe(Effect.orElseSucceed(() => ({ namespace: Option.none<string>() })))
);

/**
 * Bare asset destroy for the deletion hook: the live asset goes first, then
 * any account-owned staging assets left behind by a previously failed
 * promotion, so deletion leaves no recoverable copies. A missing namespace
 * fails closed; an uncertain provider outcome fails retryably.
 */
export const destroyCustomerAvatar = (
  cloudinary: CloudinaryService["Service"],
  namespace: Option.Option<string>,
  accountId: CustomerAccountId
): Effect.Effect<
  void,
  CustomerAvatarProviderError | CustomerAvatarUnavailableError
> =>
  Option.match(namespace, {
    onNone: (): Effect.Effect<
      void,
      CustomerAvatarProviderError | CustomerAvatarUnavailableError
    > => Effect.fail(new CustomerAvatarUnavailableError({})),
    onSome: (resolved) =>
      destroyAssetById(cloudinary, livePublicIdFor(resolved, accountId)).pipe(
        Effect.andThen(destroyStaging(cloudinary, resolved, accountId))
      ),
  }).pipe(Effect.uninterruptible);

interface ICustomerAvatarAssets {
  /**
   * Bare asset destroy for the deletion hook, which already holds the
   * account advisory lock: a missing asset is success, an uncertain
   * provider outcome is a retryable failure so identity removal waits.
   */
  readonly destroy: (
    accountId: CustomerAccountId
  ) => Effect.Effect<
    void,
    CustomerAvatarProviderError | CustomerAvatarUnavailableError
  >;
}

/** The account's avatar assets as account deletion removes them. */
export class CustomerAvatarAssets extends Context.Service<
  CustomerAvatarAssets,
  ICustomerAvatarAssets
>()("@deskohub/workspace-backend/account/CustomerAvatarAssets") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const cloudinary = yield* CloudinaryService;
      const { namespace } = yield* CustomerAvatarSettings;
      return {
        destroy: (accountId) =>
          destroyCustomerAvatar(cloudinary, namespace, accountId),
      } satisfies ICustomerAvatarAssets;
    })
  );
}
