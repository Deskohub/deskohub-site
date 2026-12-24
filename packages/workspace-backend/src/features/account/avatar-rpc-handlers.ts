import { CloudinaryService } from "@deskohub/cloudinary/runtime";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { isCustomerAccountRefusal } from "@deskohub/workspace-domain/features/account/customer-account";
import { AvatarRpcs, AvatarUnavailable } from "@deskohub/workspace-rpc";
import { Config, Effect, Layer, Schema } from "effect";
import {
  answerFailure,
  logUnavailableFailure,
} from "../../shared/answer-unavailable";
import { WorkspaceCloudinaryFromConfig } from "../../shared/cloudinary";
import { checkoutAccountAuthentication } from "../checkout/checkout-discount-runtime";
import { accountAccessRefused } from "./account-rpc-handlers";
import { decideReleaseForCaller } from "./auth/caller-release";
import {
  AccountFeatureWithheldError,
  requireAccountFeature,
} from "./backend/account-feature-withheld";
import { AccountAvatarReleaseGate } from "./backend/account-release-gates";
import { AccountAvatarReleaseGateForRun } from "./backend/account-release-gates-run";
import type { CurrentCustomerAccount } from "./backend/current-customer-account";
import { CustomerAccountLinkRepository } from "./backend/customer-account-link.repository";
import { CustomerAccountSections } from "./backend/customer-account-sections";
import type { CustomerAuthentication } from "./backend/customer-authentication.service";
import {
  type CustomerAvatarProviderError,
  CustomerAvatarSettings,
  CustomerAvatarStagingToken,
  CustomerAvatarUnavailableError,
  commitStagedCustomerAvatar,
  destroyAssetById,
  destroyStaging,
  livePublicIdFor,
  requireCustomerAvatarNamespace,
  resolveCustomerAvatarNamespace,
  signCustomerAvatarUpload,
} from "./backend/customer-avatar-storage";
import { requireLinkedCustomerAccount } from "./backend/linked-customer-account";
import { rpcCurrentCustomerAccount } from "./backend/rpc-current-customer-account";
import { requireVerifiedSession } from "./backend/verified-customer-session";

/** What the avatar handlers run against; tests provide their own. */
export type AvatarRpcDependencies =
  | CloudinaryService
  | CustomerAvatarSettings
  | CustomerAccountSections
  | CurrentCustomerAccount
  | CustomerAuthentication;

/**
 * The container's avatar namespace: production writes `avatars/production`,
 * a preview writes under the commit it serves, the same commit its website
 * reads from. Any other stage, such as the sandbox, fails closed.
 */
const CustomerAvatarSettingsFromConfig = Layer.effect(
  CustomerAvatarSettings,
  Effect.gen(function* () {
    const stage = yield* Config.String("WORKSPACE_DEPLOYMENT_STAGE").pipe(
      Config.withDefault("")
    );
    const revision = yield* Config.String("WORKSPACE_REVISION_SHA").pipe(
      Config.withDefault("")
    );
    return {
      namespace: resolveCustomerAvatarNamespace({
        VERCEL_ENV: stage,
        WORKSPACE_REVISION_SHA: revision,
      }),
    };
  })
);

/**
 * The verified session, the avatar release for the caller, then the
 * session's linked account, in the order the website admits a mutation: a
 * withheld release refuses before the deletion refusal.
 */
const admitted = requireVerifiedSession.pipe(
  Effect.andThen(
    requireAccountFeature(
      "avatars",
      decideReleaseForCaller(
        AccountAvatarReleaseGate.isOpen.pipe(
          Effect.provide(AccountAvatarReleaseGateForRun)
        )
      )
    )
  ),
  Effect.andThen(requireLinkedCustomerAccount)
);

/**
 * The account's media critical section: under the account lock, with the
 * session rechecked, and uninterruptible while provider work is in flight.
 */
const guarded = <A, E, R>(
  accountId: CustomerAccountId,
  mutation: Effect.Effect<A, E, R>
) =>
  Effect.flatMap(CustomerAccountSections, (sections) =>
    sections.withActiveAccount(accountId, Effect.uninterruptible(mutation), {
      recheck: "session",
    })
  );

const orAvatarRefused = answerFailure(
  (error: { readonly _tag: string }) => {
    if (error instanceof AccountFeatureWithheldError) {
      return new AvatarUnavailable({ reason: "withheld" });
    }
    if (error instanceof CustomerAvatarUnavailableError) {
      return new AvatarUnavailable({ reason: "namespace" });
    }
    return accountAccessRefused(error);
  },
  (error) =>
    error instanceof AccountFeatureWithheldError ||
    isCustomerAccountRefusal(error)
);

/** The media provider failed; the customer may try again. */
const retryable = (error: CustomerAvatarProviderError) =>
  Effect.as(logUnavailableFailure("retryable", error), {
    status: "retryable",
  } as const);

const noInvalidation = <A>(result: A) => ({ result, invalidated: [] });

export const makeAvatarRpcHandlers = <E extends { readonly _tag: string }, R>(
  dependencies: Layer.Layer<AvatarRpcDependencies, E, R>
) =>
  AvatarRpcs.toLayer(
    AvatarRpcs.of({
      // Signing writes nothing: the upload stays in the account's staging
      // folder until committed, and deletion clears staging too.
      "Avatar.prepareUpload": Effect.fnUntraced(
        function* () {
          const account = yield* admitted;
          const namespace = yield* requireCustomerAvatarNamespace;
          const cloudinary = yield* CloudinaryService;
          return yield* guarded(
            account.accountId,
            signCustomerAvatarUpload(cloudinary, namespace, account.accountId)
          );
        },
        Effect.provide(dependencies),
        orAvatarRefused
      ),
      "Avatar.commitUpload": Effect.fnUntraced(
        function* ({ token }) {
          const account = yield* admitted;
          const namespace = yield* requireCustomerAvatarNamespace;
          const cloudinary = yield* CloudinaryService;
          if (!Schema.is(CustomerAvatarStagingToken)(token)) {
            return noInvalidation({
              status: "rejected",
              reason: "file-missing",
            } as const);
          }
          const outcome = yield* guarded(
            account.accountId,
            commitStagedCustomerAvatar(
              cloudinary,
              namespace,
              account.accountId,
              token
            )
          ).pipe(
            Effect.map((avatar) => ({ status: "uploaded", avatar }) as const),
            Effect.catchTag("CustomerAvatarRejectedError", (error) =>
              Effect.succeed({
                status: "rejected",
                reason: error.reason,
              } as const)
            ),
            Effect.catchTag("CustomerAvatarProviderError", retryable)
          );
          return noInvalidation(outcome);
        },
        Effect.provide(dependencies),
        orAvatarRefused
      ),
      "Avatar.remove": Effect.fnUntraced(
        function* () {
          const account = yield* admitted;
          const namespace = yield* requireCustomerAvatarNamespace;
          const cloudinary = yield* CloudinaryService;
          const outcome = yield* guarded(
            account.accountId,
            destroyAssetById(
              cloudinary,
              livePublicIdFor(namespace, account.accountId)
            ).pipe(
              Effect.andThen(
                destroyStaging(cloudinary, namespace, account.accountId)
              )
            )
          ).pipe(
            Effect.as({ status: "removed" } as const),
            Effect.catchTag("CustomerAvatarProviderError", retryable)
          );
          return noInvalidation(outcome);
        },
        Effect.provide(dependencies),
        orAvatarRefused
      ),
    })
  );

export const AvatarRpcHandlers = makeAvatarRpcHandlers(
  Layer.mergeAll(
    WorkspaceCloudinaryFromConfig,
    CustomerAvatarSettingsFromConfig,
    rpcCurrentCustomerAccount,
    checkoutAccountAuthentication,
    CustomerAccountSections.Default.pipe(
      Layer.provide(CustomerAccountLinkRepository.Default),
      Layer.provide(checkoutAccountAuthentication)
    )
  )
);
