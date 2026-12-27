import {
  type CloudinaryAsset,
  type CloudinaryPublicId,
  CloudinaryPublicIdSchema,
} from "@deskohub/cloudinary";
import { buildVersionedDeliveryUrl } from "@deskohub/cloudinary/delivery";
import type { CloudinaryService } from "@deskohub/cloudinary/runtime";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  type DeploymentIdentitySettings,
  resolveDeploymentIdentity,
} from "@deskohub/workspace-telemetry/deployment-identity";
import { Context, Data, Effect, Option, Schema } from "effect";

/**
 * Closed public rejection contract. Each reason names one recognized input
 * policy violation; values are safe to expose to the client and to log.
 */
export type CustomerAvatarRejectionReason =
  | "file-missing"
  | "file-too-large"
  | "unsupported-format"
  | "undecodable-image"
  | "image-dimensions-too-large";

export class CustomerAvatarRejectedError extends Data.TaggedError(
  "CustomerAvatarRejectedError"
)<{
  readonly reason: CustomerAvatarRejectionReason;
}> {}

/** The bound of the stored avatar, whichever path normalized it. */
export const customerAvatarOutputMaxDimension = 512;

/**
 * The avatar asset as the account page and actions see it: a versioned
 * delivery URL derived from the asset itself, never persisted anywhere.
 */
export type CustomerAvatar = {
  readonly url: string;
  readonly version?: number;
};

/** Retryable media-provider failure; the operation may safely be retried. */
export class CustomerAvatarProviderError extends Data.TaggedError(
  "CustomerAvatarProviderError"
)<{ readonly cause?: unknown }> {
  static fromCause = (cause: unknown) =>
    new CustomerAvatarProviderError({ cause });
}

/**
 * Fail-closed namespace failure: the avatar feature is unavailable because
 * the deployment namespace cannot be determined. The feature never falls
 * back to the production namespace.
 */
export class CustomerAvatarUnavailableError extends Data.TaggedError(
  "CustomerAvatarUnavailableError"
)<Record<string, never>> {}

export type CustomerAvatarError =
  | CustomerAvatarRejectedError
  | CustomerAvatarUnavailableError
  | CustomerAvatarProviderError;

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
 * Environment-scoped avatar settings. A `none` namespace keeps the account
 * page working (initials fallback) while mutations report the avatar feature
 * as unavailable. Each host provides its own resolution.
 */
export class CustomerAvatarSettings extends Context.Service<
  CustomerAvatarSettings,
  { readonly namespace: Option.Option<string> }
>()("@deskohub-workspace/account/CustomerAvatarSettings") {}

/** The namespace, or the fail-closed unavailable failure. */
export const requireCustomerAvatarNamespace = Effect.flatMap(
  CustomerAvatarSettings,
  (settings) =>
    Option.match(settings.namespace, {
      onSome: (namespace) => Effect.succeed(namespace),
      onNone: () => Effect.fail(new CustomerAvatarUnavailableError({})),
    })
);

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
  cloudinary
    .destroyAsset(publicId)
    .pipe(
      Effect.asVoid,
      Effect.mapError(CustomerAvatarProviderError.fromCause)
    );

/**
 * Bounded listing of one account's retained staging assets. The listing goes
 * through the sanitized folder-listing call, which never logs the
 * account-bearing folder or any returned asset identity.
 */
const stagingRecoveryBatchSize = 8;

const listStagedAssets = (
  cloudinary: CloudinaryService["Service"],
  folder: string
): Effect.Effect<readonly CloudinaryAsset[], CustomerAvatarProviderError> =>
  cloudinary
    .listFolderAssets(folder, { maxResults: stagingRecoveryBatchSize })
    .pipe(Effect.mapError(CustomerAvatarProviderError.fromCause));

/**
 * Recovers a staging asset retained by a previously failed promotion — but
 * only when the live lookup definitively reports that no live avatar
 * exists. A live asset means recovery would overwrite a newer image with an
 * older retained one, so it is skipped; a lookup failure is also skipped
 * (the stale staging simply becomes cleanup material for deletion). A
 * recovery failure never blocks the fresh upload, which promotes over the
 * live ID anyway.
 */
export const recoverRetainedStaging = (
  cloudinary: CloudinaryService["Service"],
  namespace: string,
  accountId: CustomerAccountId
): Effect.Effect<void, never> =>
  cloudinary.getByPublicId(livePublicIdFor(namespace, accountId)).pipe(
    Effect.catch((error) =>
      error._tag === "CloudinarySearchError" && error.httpCode === 404
        ? Effect.succeed(null)
        : Effect.fail(CustomerAvatarProviderError.fromCause(error))
    ),
    Effect.flatMap((liveAsset) =>
      liveAsset
        ? Effect.void
        : listStagedAssets(
            cloudinary,
            accountStagingFolder(namespace, accountId)
          ).pipe(
            Effect.flatMap(([staged]) =>
              staged === undefined
                ? Effect.void
                : promoteStaged(
                    cloudinary,
                    staged,
                    livePublicIdFor(namespace, accountId)
                  ).pipe(Effect.asVoid)
            )
          )
    ),
    Effect.ignore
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
    .pipe(Effect.mapError(CustomerAvatarProviderError.fromCause));

/**
 * Stage upload under a unique temporary public ID. Replacement works
 * because promotion (below) renames onto the fixed live public ID with
 * overwrite; the live asset is never written directly.
 *
 * The staged asset — including the provider's immutable `asset_id` — is
 * owned across the whole upload lifecycle: the provider can accept the
 * bytes and still fail the call (lost or undecodable response), so a failed
 * upload destroys the known staging ID best-effort instead of leaving an
 * orphan, and the identity is what reconciles an ambiguous promotion.
 */
export const stageUpload = (
  cloudinary: CloudinaryService["Service"],
  namespace: string,
  accountId: CustomerAccountId,
  bytes: Uint8Array
): Effect.Effect<CloudinaryAsset, CustomerAvatarProviderError> =>
  Effect.sync(() => crypto.randomUUID()).pipe(
    Effect.flatMap((token) => {
      const folder = accountStagingFolder(namespace, accountId);
      const stagedId = Schema.decodeSync(CloudinaryPublicIdSchema)(
        `${folder}/${token}`
      );
      return cloudinary
        .uploadImage({
          bytes,
          publicId: Schema.decodeSync(CloudinaryPublicIdSchema)(token),
          folder,
        })
        .pipe(
          Effect.catch((error) =>
            cloudinary
              .destroyAsset(stagedId)
              .pipe(
                Effect.ignore,
                Effect.andThen(
                  Effect.fail(CustomerAvatarProviderError.fromCause(error))
                )
              )
          )
        );
    })
  );

export const lookupAssetOrNone = (
  cloudinary: CloudinaryService["Service"],
  publicId: CloudinaryPublicId
): Effect.Effect<CloudinaryAsset | null, never> =>
  cloudinary
    .getByPublicId(publicId)
    .pipe(Effect.catch(() => Effect.succeed(null)));

const destroyStagedBestEffort = (
  cloudinary: CloudinaryService["Service"],
  stagedId: CloudinaryPublicId
): Effect.Effect<void, never> =>
  Effect.ignore(cloudinary.destroyAsset(stagedId).pipe(Effect.asVoid));

/**
 * Promotes the staged asset onto the account's fixed live public ID. The
 * provider does not document rename-with-overwrite as atomic, so a failure
 * is uncertain: the promotion may have committed while the response was
 * lost. After the provider-level retry, the outcome is reconciled against
 * the live public ID before anything is destroyed — the staged asset may
 * be the only recoverable copy of the customer's upload.
 *
 * Reconciliation is identity-checked: the staged asset's immutable
 * `asset_id` survives the rename, so an asset found at the live ID counts
 * as the promoted upload only when its identity matches. The previous live
 * image may still be the asset at the live ID, and "any asset present" is
 * never treated as proof of promotion.
 *
 * - An identity match reports success with the live asset's versioned
 *   identity; staging is cleaned up best-effort.
 * - On source-missing reconciliation, an identity mismatch, missing identity,
 *   or lookup failure remains unknown: nothing is destroyed and a retryable
 *   failure is reported. After an ambiguous retry, a different known live
 *   identity proves the previous avatar remains, so staging is cleaned and
 *   the operation fails retryably.
 * - A definitive provider rejection cleans up staging without changing the
 *   prior live asset. An ambiguous rename is retried once and then reconciled
 *   by immutable asset identity; if no live asset can be identity-confirmed,
 *   staging is retained as the recoverable copy.
 */
export const promoteStaged = (
  cloudinary: CloudinaryService["Service"],
  staged: CloudinaryAsset,
  liveId: CloudinaryPublicId
): Effect.Effect<CloudinaryAsset, CustomerAvatarProviderError> => {
  const stagedId = staged.public_id;
  const stagedAssetId = staged.asset_id;
  const attemptRename = () =>
    cloudinary.renameAsset(stagedId, liveId, { overwrite: true });
  const isKnownRenameFailure = (error: {
    readonly reason?: string;
    readonly httpCode?: number;
  }) =>
    error.reason === "target-exists" ||
    (error.reason === "failed" &&
      error.httpCode !== undefined &&
      error.httpCode >= 400 &&
      error.httpCode < 500 &&
      error.httpCode !== 499);
  const failAfterKnownFailure = <E>(error: E) =>
    Effect.andThen(
      destroyStagedBestEffort(cloudinary, stagedId),
      Effect.fail(CustomerAvatarProviderError.fromCause(error))
    );

  /**
   * The staged source is gone after a `source-missing` outcome. The asset
   * at the live ID is this upload only when its immutable identity matches
   * the staged upload's; anything else (the previous avatar, an unknown
   * asset, no identity to compare, or a failed lookup) stays uncertain.
   */
  const reconcileSourceMissing = <E>(
    error: E
  ): Effect.Effect<CloudinaryAsset, CustomerAvatarProviderError> =>
    lookupAssetOrNone(cloudinary, liveId).pipe(
      Effect.flatMap((liveAsset) =>
        liveAsset?.asset_id !== undefined &&
        liveAsset.asset_id === stagedAssetId
          ? Effect.as(destroyStagedBestEffort(cloudinary, stagedId), liveAsset)
          : Effect.fail(CustomerAvatarProviderError.fromCause(error))
      )
    );

  const reconcile = (error: {
    readonly reason?: string;
    readonly httpCode?: number;
  }): Effect.Effect<CloudinaryAsset, CustomerAvatarProviderError> => {
    if (error.reason === "source-missing") {
      return reconcileSourceMissing(error);
    }
    if (isKnownRenameFailure(error)) {
      // A definitive provider rejection did not promote this staged asset.
      // Clean it up while leaving the prior live asset untouched.
      return failAfterKnownFailure(error);
    }

    // The outcome is uncertain: retry promotion once, then reconcile against
    // the immutable provider identity before cleanup.
    return attemptRename().pipe(
      Effect.catch((retryError) => {
        if (retryError.reason === "source-missing") {
          return reconcileSourceMissing(retryError);
        }

        return lookupAssetOrNone(cloudinary, liveId).pipe(
          Effect.flatMap((liveAsset) => {
            if (
              liveAsset?.asset_id !== undefined &&
              liveAsset.asset_id === stagedAssetId
            ) {
              return Effect.as(
                destroyStagedBestEffort(cloudinary, stagedId),
                liveAsset
              );
            }
            if (liveAsset?.asset_id !== undefined) {
              // The old live identity is still present, so neither rename
              // promoted this staged asset.
              return failAfterKnownFailure(retryError);
            }
            // With no identity-confirmed live asset, the outcome remains
            // unknown. Keep staging as the recoverable copy and fail.
            return Effect.fail(
              CustomerAvatarProviderError.fromCause(retryError)
            );
          })
        );
      })
    );
  };

  return attemptRename().pipe(Effect.catch(reconcile));
};

export const toAvatar = (asset: CloudinaryAsset): CustomerAvatar => ({
  url: buildVersionedDeliveryUrl(asset),
  version: asset.version,
});

/**
 * The fixed incoming transformation of a direct upload: Cloudinary converts
 * the image to WebP within 512x512 before storing it, keeps only that
 * output, and drops the original with its metadata.
 */
const customerAvatarDirectTransformation = `c_limit,w_${customerAvatarOutputMaxDimension},h_${customerAvatarOutputMaxDimension}`;

/**
 * Cloudinary stores an upload whose format is in `allowed_formats` as-is and
 * converts any other input to the signed fallback `format` before storing it.
 * Allowing only WebP with a WebP fallback therefore stores every accepted
 * upload as WebP; it does not restrict input formats. The browser pre-check
 * limits input to JPEG, PNG, and WebP up to 2 MiB, and the commit refuses any
 * staged asset that isn't WebP.
 */
const directUploadFormats = ["webp"] as const;

/** The opaque, per-upload staging token the browser hands back on commit. */
export const CustomerAvatarStagingToken = Schema.String.check(Schema.isUUID());

/**
 * Signs a browser upload into the account's staging folder under a fresh
 * staging token. Every field is signed, so the browser can change neither
 * the account folder nor the conversion; the stored asset only becomes the
 * avatar once committed.
 */
export const signCustomerAvatarUpload = (
  cloudinary: CloudinaryService["Service"],
  namespace: string,
  accountId: CustomerAccountId
) =>
  Effect.sync(() => crypto.randomUUID()).pipe(
    Effect.flatMap((token) =>
      cloudinary
        .signImageUpload({
          publicId: Schema.decodeSync(CloudinaryPublicIdSchema)(token),
          folder: accountStagingFolder(namespace, accountId),
          transformation: customerAvatarDirectTransformation,
          allowedFormats: directUploadFormats,
          fallbackFormat: "webp",
        })
        .pipe(Effect.map((upload) => ({ token, ...upload })))
    )
  );

/**
 * Promotes a directly uploaded staging asset onto the live avatar. The
 * staging ID is rebuilt from the account and the token, so a commit can only
 * ever reach this account's own uploads. The stored asset must be the
 * converted WebP within bounds; anything else is destroyed and refused.
 */
export const commitStagedCustomerAvatar = Effect.fn(
  "account.commitStagedCustomerAvatar"
)(function* (
  cloudinary: CloudinaryService["Service"],
  namespace: string,
  accountId: CustomerAccountId,
  token: string
) {
  const stagedId = Schema.decodeSync(CloudinaryPublicIdSchema)(
    `${accountStagingFolder(namespace, accountId)}/${token}`
  );
  const staged = yield* cloudinary
    .getByPublicId(stagedId)
    .pipe(
      Effect.mapError((error) =>
        error.httpCode === 404
          ? new CustomerAvatarRejectedError({ reason: "file-missing" })
          : CustomerAvatarProviderError.fromCause(error)
      )
    );
  const rejection = directUploadRejection(staged);
  if (rejection !== undefined) {
    yield* destroyStagedBestEffort(cloudinary, stagedId);
    return yield* new CustomerAvatarRejectedError({ reason: rejection });
  }
  const promoted = yield* promoteStaged(
    cloudinary,
    staged,
    livePublicIdFor(namespace, accountId)
  );
  return toAvatar(promoted);
});

const directUploadRejection = (
  asset: CloudinaryAsset
): CustomerAvatarRejectionReason | undefined => {
  if (asset.resource_type !== "image" || asset.format !== "webp") {
    return "unsupported-format";
  }
  if (
    asset.width > customerAvatarOutputMaxDimension ||
    asset.height > customerAvatarOutputMaxDimension
  ) {
    return "image-dimensions-too-large";
  }
  return undefined;
};
