import {
  type CloudinaryPublicId,
  CloudinaryPublicIdSchema,
} from "@deskohub/cloudinary";
import { CloudinaryService } from "@deskohub/cloudinary/runtime";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  type DeploymentIdentitySettings,
  resolveDeploymentIdentity,
} from "@deskohub/workspace-telemetry/deployment-identity";
import { Config, Context, Data, Effect, Layer, Option, Schema } from "effect";

/** Retryable media-provider failure; the operation may safely be retried. */
export class CustomerAvatarProviderError extends Data.TaggedError(
  "CustomerAvatarProviderError"
)<Record<string, never>> {}

/**
 * Fail-closed namespace failure: the avatar feature is unavailable because
 * the deployment namespace cannot be determined. The feature never falls
 * back to the production namespace.
 */
export class CustomerAvatarUnavailableError extends Data.TaggedError(
  "CustomerAvatarUnavailableError"
)<Record<string, never>> {}

/**
 * The avatar folder namespace for one environment. A preview deployment
 * writes only into its own immutable commit-scoped namespace; when that
 * scope cannot be determined the result is `Option.none()` and every avatar
 * mutation fails closed. There is no code path that returns the production
 * namespace outside the production environment.
 */
export const deriveCustomerAvatarNamespace = (deployment: {
  readonly vercelEnvironment: string;
  readonly deploymentId: Option.Option<string>;
}): Option.Option<string> => {
  switch (deployment.vercelEnvironment) {
    case "production":
      return Option.some("avatars/production");
    case "development":
      return Option.some("avatars/development");
    case "preview":
      return Option.flatMap(deployment.deploymentId, (id) => {
        const immutablePreviewId = id.trim();
        return immutablePreviewId.length > 0
          ? Option.some(`avatars/preview/${immutablePreviewId}`)
          : Option.none();
      });
    default:
      return Option.none();
  }
};

/**
 * The avatar namespace of a deployment from its settings: its stage, and the
 * commit that scopes a preview, whichever host names it.
 */
export const resolveCustomerAvatarNamespace = (
  settings: DeploymentIdentitySettings & { readonly VERCEL_ENV: string }
): Option.Option<string> =>
  deriveCustomerAvatarNamespace({
    vercelEnvironment: settings.VERCEL_ENV,
    deploymentId: Option.fromUndefinedOr(
      resolveDeploymentIdentity(settings).revisionSha
    ),
  });

/**
 * Environment-scoped avatar settings resolved once at layer construction.
 * A `none` namespace keeps the account page working (initials fallback)
 * while mutations report the avatar feature as unavailable.
 */
export class CustomerAvatarSettings extends Context.Service<
  CustomerAvatarSettings,
  { readonly namespace: Option.Option<string> }
>()("@deskohub-workspace/account/CustomerAvatarSettings") {
  /**
   * The container's settings: its stage and the website commit it serves. A
   * preview namespace comes from `WORKSPACE_REVISION_SHA`, or else from
   * `WORKSPACE_PREVIEW_COMMIT_SHA`, the website commit a preview container is
   * bound to; never from the Cloud Run revision, which names no website
   * commit. Without either every avatar mutation fails closed.
   */
  static Container = Layer.effect(
    this,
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
      ({
        VERCEL_ENV,
        WORKSPACE_REVISION_SHA,
        WORKSPACE_PREVIEW_COMMIT_SHA,
      }) => ({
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
}

/**
 * The deterministic per-account staging prefix inside the environment
 * namespace. Every attempt still stages under a unique UUID suffix, but the
 * prefix itself is computed, so retained staging assets stay discoverable
 * for recovery and deletion without persisting any avatar state in Neon.
 */
export const accountStagingFolder = (
  namespace: string,
  accountId: CustomerAccountId
): string => `${namespace}-staging/${accountId}`;

export const livePublicIdFor = (
  namespace: string,
  accountId: CustomerAccountId
): CloudinaryPublicId =>
  Schema.decodeSync(CloudinaryPublicIdSchema)(`${namespace}/${accountId}`);

export const destroyAssetById = (
  cloudinary: CloudinaryService["Service"],
  publicId: CloudinaryPublicId
): Effect.Effect<void, CustomerAvatarProviderError> =>
  cloudinary.destroyAsset(publicId).pipe(
    Effect.asVoid,
    Effect.mapError(() => new CustomerAvatarProviderError({}))
  );

/**
 * Deletes all account-owned staging assets through Cloudinary's explicit
 * delete-by-public-ID-prefix API. Search is eventually consistent and cannot
 * prove that the folder is empty. The provider package follows deletion
 * cursors with a bounded page limit; malformed, failed, or incomplete
 * results keep account deletion retryable.
 */
export const destroyStaging = (
  cloudinary: CloudinaryService["Service"],
  namespace: string,
  accountId: CustomerAccountId
): Effect.Effect<void, CustomerAvatarProviderError> =>
  cloudinary
    .deleteResourcesByPublicIdPrefix(
      Schema.decodeSync(CloudinaryPublicIdSchema)(
        `${accountStagingFolder(namespace, accountId)}/`
      )
    )
    .pipe(Effect.mapError(() => new CustomerAvatarProviderError({})));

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
