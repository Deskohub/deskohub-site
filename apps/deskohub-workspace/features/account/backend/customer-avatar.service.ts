import "server-only";

import { buildVersionedDeliveryUrl } from "@deskohub/cloudinary/delivery";
import { CloudinaryService } from "@deskohub/cloudinary/server";
import {
  type CustomerAvatar,
  type CustomerAvatarError,
  CustomerAvatarProviderError,
  CustomerAvatarRejectedError,
  CustomerAvatarSettings as CustomerAvatarSettingsCapability,
  CustomerAvatarUnavailableError,
  destroyAssetById,
  destroyStaging,
  livePublicIdFor,
  promoteStaged,
  recoverRetainedStaging,
  resolveCustomerAvatarNamespace,
  stageUpload,
  toAvatar,
} from "@deskohub/workspace-backend/features/account/backend/customer-avatar-storage";
import {
  customerAvatarMaxUploadBytes,
  customerAvatarMediaTypes,
} from "@deskohub/workspace-customer-api";
import { Context, Effect, Layer, Option } from "effect";
import { env } from "@/env";
import { WorkspaceCloudinaryLayer } from "@/shared/backend/cloudinary";
import type {
  CustomerAccountAccessError,
  CustomerAccountId,
} from "../customer-account";
import { CustomerAccountSections } from "./customer-account-sections";
import { normalizeCustomerAvatar } from "./customer-avatar-normalization";

export {
  CustomerAvatarProviderError,
  type CustomerAvatarRejectionReason,
  CustomerAvatarUnavailableError,
  deriveCustomerAvatarNamespace,
  resolveCustomerAvatarNamespace,
} from "@deskohub/workspace-backend/features/account/backend/customer-avatar-storage";

type CustomerAvatarUploadInput = {
  readonly bytes: Uint8Array;
  readonly declaredSize: number;
  readonly declaredMediaType: string;
};

/** The website's avatar namespace, resolved once from its deployment. */
export class CustomerAvatarSettings extends CustomerAvatarSettingsCapability {
  static Live = Layer.sync(CustomerAvatarSettingsCapability, () => ({
    namespace: resolveCustomerAvatarNamespace(env),
  }));
}

interface ICustomerAvatarService {
  /**
   * Normalizes and stores the upload as the account's single avatar. The
   * previous avatar stays live until the provider confirms the promotion.
   * Runs under the account advisory lock and re-checks the verified session
   * for this account and the deletion marker.
   */
  readonly upload: (
    accountId: CustomerAccountId,
    input: CustomerAvatarUploadInput
  ) => Effect.Effect<
    CustomerAvatar,
    CustomerAvatarError | CustomerAccountAccessError
  >;
  /**
   * Removes the avatar; a missing asset is success, a failed or uncertain
   * destroy is a retryable failure. Same guarded preconditions as upload.
   */
  readonly remove: (
    accountId: CustomerAccountId
  ) => Effect.Effect<
    void,
    | CustomerAvatarProviderError
    | CustomerAvatarUnavailableError
    | CustomerAccountAccessError
  >;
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
  /**
   * Reads the current avatar for page render: `null` when the account has
   * no avatar, a typed failure only when the provider is unreachable.
   */
  readonly lookup: (
    accountId: CustomerAccountId
  ) => Effect.Effect<
    CustomerAvatar | null,
    CustomerAvatarProviderError | CustomerAvatarUnavailableError
  >;
}

export class CustomerAvatarService extends Context.Service<
  CustomerAvatarService,
  ICustomerAvatarService
>()("@deskohub-workspace/account/CustomerAvatarService") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const cloudinary = yield* CloudinaryService;
      const sections = yield* CustomerAccountSections;
      const settings = yield* CustomerAvatarSettings;

      const requireNamespace: Effect.Effect<
        string,
        CustomerAvatarUnavailableError
      > = Option.match(settings.namespace, {
        onSome: (namespace) => Effect.succeed(namespace),
        onNone: () => Effect.fail(new CustomerAvatarUnavailableError({})),
      });

      const destroyById = (publicId: Parameters<typeof destroyAssetById>[1]) =>
        destroyAssetById(cloudinary, publicId);

      /**
       * Runs an avatar mutation in the account's section, which re-reads the
       * verified session and the authoritative account state under the
       * lock, so a concurrent revocation or deletion marker stops provider
       * work. A concurrent deletion marker can only land before or after the
       * whole mutation.
       *
       * The whole media critical section — provider calls, reconciliation,
       * and cleanup — is uninterruptible while the lock is held: a timed-out
       * action (or any interruption) cannot release the lock while a
       * provider rename, upload, or destroy is still in flight, so no late
       * provider mutation can land after a concurrent deletion destroyed the
       * avatar and removed the identity. Provider requests stay bounded well
       * under the 45s action timeout by the package's transient-retry
       * schedule (at most 2 retries with sub-second backoff).
       */
      const guarded = <A, E, R>(
        accountId: CustomerAccountId,
        mutation: Effect.Effect<A, E, R>
      ): Effect.Effect<A, E | CustomerAccountAccessError, R> =>
        sections.withActiveAccount(
          accountId,
          Effect.uninterruptible(mutation),
          { recheck: "session" }
        );

      /**
       * Bare asset destroy for the deletion hook: the live asset goes first,
       * then any account-owned staging assets left behind by a previously
       * failed promotion are removed so deletion leaves no recoverable
       * copies. An uncertain live or staging outcome fails retryably so
       * identity removal waits; missing assets are idempotent success.
       * Uninterruptible so the outcome always settles before the caller's
       * lock is released.
       */
      const destroy: ICustomerAvatarService["destroy"] = (accountId) =>
        requireNamespace.pipe(
          Effect.andThen((namespace) =>
            destroyById(livePublicIdFor(namespace, accountId)).pipe(
              Effect.andThen(destroyStaging(cloudinary, namespace, accountId))
            )
          ),
          Effect.uninterruptible
        );

      const remove: ICustomerAvatarService["remove"] = (accountId) =>
        guarded(accountId, destroy(accountId));

      const lookup: ICustomerAvatarService["lookup"] = (accountId) =>
        requireNamespace.pipe(
          Effect.andThen((namespace) =>
            cloudinary
              .getByPublicId(livePublicIdFor(namespace, accountId))
              .pipe(
                Effect.map(toAvatar),
                Effect.catch((error) =>
                  error._tag === "CloudinarySearchError" &&
                  error.httpCode === 404
                    ? Effect.succeed(null)
                    : Effect.fail(new CustomerAvatarProviderError({}))
                )
              )
          )
        );

      const upload: ICustomerAvatarService["upload"] = (accountId, input) =>
        guarded(
          accountId,
          requireNamespace.pipe(
            Effect.andThen((namespace) =>
              Effect.flatMap(validateUploadInput(input), () =>
                Effect.flatMap(
                  normalizeCustomerAvatar(input.bytes),
                  (normalized) =>
                    Effect.flatMap(
                      recoverRetainedStaging(
                        cloudinary,
                        namespace,
                        accountId
                      ).pipe(Effect.ignore),
                      () =>
                        Effect.flatMap(
                          stageUpload(
                            cloudinary,
                            namespace,
                            accountId,
                            normalized
                          ),
                          (staged) =>
                            Effect.flatMap(
                              promoteStaged(
                                cloudinary,
                                staged,
                                livePublicIdFor(namespace, accountId)
                              ),
                              (promoted) =>
                                Effect.succeed({
                                  url: buildVersionedDeliveryUrl(promoted),
                                  version: promoted.version,
                                })
                            )
                        )
                    )
                )
              )
            )
          )
        );

      return {
        upload,
        remove,
        destroy,
        lookup,
      } satisfies ICustomerAvatarService;
    })
  );

  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        CustomerAvatarSettings.Live,
        CustomerAccountSections.Live,
        WorkspaceCloudinaryLayer
      )
    )
  );
}

const allowedMediaTypes: ReadonlySet<string> = new Set(
  customerAvatarMediaTypes
);

/**
 * Checks the claimed and actual byte size and the declared media type
 * against the input policy before any bytes are decoded.
 */
const validateUploadInput = (
  input: CustomerAvatarUploadInput
): Effect.Effect<void, CustomerAvatarRejectedError> =>
  !allowedMediaTypes.has(input.declaredMediaType)
    ? Effect.fail(
        new CustomerAvatarRejectedError({ reason: "unsupported-format" })
      )
    : Effect.succeed(undefined).pipe(
        Effect.filterOrFail(
          () =>
            input.declaredSize <= customerAvatarMaxUploadBytes &&
            input.bytes.byteLength <= customerAvatarMaxUploadBytes,
          () => new CustomerAvatarRejectedError({ reason: "file-too-large" })
        )
      );
