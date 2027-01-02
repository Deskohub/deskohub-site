"use server";

import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Effect, Layer, Schema } from "effect";
import { revalidatePath } from "next/cache";
import { accountActionError } from "@/features/account/account-action-guards";
import { AccountFeatureWithheldError } from "@/features/account/backend/account-feature-withheld";
import { AccountAvatarReleaseGate } from "@/features/account/backend/account-release-gates";
import {
  commitAvatarUploadOverRpc,
  prepareAvatarUploadOverRpc,
  removeAvatarOverRpc,
} from "@/features/account/backend/avatar-transport.server";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { CustomerAvatarService } from "@/features/account/backend/customer-avatar.service";
import {
  admitCurrentAvatarMutation,
  removeAccountAvatar,
  uploadAccountAvatar,
} from "@/features/account/backend/customer-avatar-mutations";
import { CustomerAccountAccessError } from "@/features/account/customer-account";
import { getAccountPath } from "@/features/account/routes";
import type { Locale } from "@/features/i18n";
import { m } from "@/features/i18n";
import { defineWorkspaceAction } from "@/shared/backend/workspace-action";
import { avatarBackend } from "@/shared/rpc/workspace-backend-preview.server";
import { PublicSafeActionError } from "@/shared/utils/safe-action-client";

export type {
  CustomerAvatarMutationResult,
  CustomerAvatarView,
} from "@/features/account/backend/customer-avatar-mutations";

type AvatarUploadInput = { readonly file: File };

const avatarInputIssue = (message: string): StandardSchemaV1.Issue => ({
  message,
});

const avatarUploadInputSchema: StandardSchemaV1<unknown, AvatarUploadInput> = {
  "~standard": {
    version: 1,
    vendor: "deskohub",
    validate: (value) => {
      if (!(value instanceof FormData)) {
        return { issues: [avatarInputIssue("Expected a file upload.")] };
      }
      const file = value.get("file");
      if (!(file instanceof File) || file.size === 0) {
        return { issues: [avatarInputIssue("Choose an image to upload.")] };
      }
      return { value: { file } };
    },
  },
};

const avatarCommitInputSchema = Schema.toStandardSchemaV1(
  Schema.Struct({ token: Schema.NonEmptyString })
);

const avatarRemoveInputSchema: StandardSchemaV1<unknown, undefined> = {
  "~standard": {
    version: 1,
    vendor: "deskohub",
    validate: () => ({ value: undefined }),
  },
};

const revalidateAccount = (locale: Locale) =>
  Effect.sync(() => revalidatePath(getAccountPath(locale), "layout"));

const unavailableError = (locale: Locale) =>
  new PublicSafeActionError({
    message: m.accountUnavailableDescription({}, { locale }),
  });

const mapAvatarActionError =
  (locale: Locale) =>
  (error: { readonly _tag: string }): PublicSafeActionError => {
    if (error instanceof PublicSafeActionError) return error;
    if (
      error instanceof CustomerAccountAccessError ||
      error instanceof AccountFeatureWithheldError
    ) {
      return accountActionError(locale)(error);
    }
    return unavailableError(locale);
  };

/**
 * The capabilities that admit a local avatar mutation. Built only once an
 * explicitly local backend is confirmed, and the media service is provided
 * only once a mutation is admitted, so a media configuration failure never
 * hides a session, release or account refusal.
 */
const avatarAdmissionLayer = () =>
  Layer.mergeAll(
    AccountAvatarReleaseGate.Live,
    CurrentCustomerAccount.ForProvidedAuthentication
  ).pipe(Layer.provideMerge(CustomerAuthentication.Default));

/**
 * Uploads the submitted file as the signed-in customer's avatar and
 * revalidates the account pages once it is stored. Only an explicitly local
 * avatar backend accepts raw uploads; RPC and preview deployments use the
 * direct upload protocol. Local admission providers, the file, and the media
 * service are touched only once the local backend is confirmed.
 */
const uploadAvatarMutation = Effect.fn(
  function* (file: File, locale: Locale) {
    const { transport, preview } = yield* avatarBackend.pipe(
      Effect.mapError(() => unavailableError(locale))
    );
    if (transport !== "local" || preview !== undefined) {
      return yield* unavailableError(locale);
    }

    const account = yield* admitCurrentAvatarMutation.pipe(
      Effect.provide(avatarAdmissionLayer())
    );

    const buffer = yield* Effect.tryPromise({
      try: () => file.arrayBuffer(),
      catch: (cause) =>
        new PublicSafeActionError({
          message: m.accountProfileAvatarErrorGeneric({}, { locale }),
          cause: cause instanceof Error ? cause : undefined,
        }),
    });

    const outcome = yield* uploadAccountAvatar(account, {
      bytes: new Uint8Array(buffer),
      declaredSize: file.size,
      declaredMediaType: file.type,
    }).pipe(Effect.provide(CustomerAvatarService.Live));

    if (outcome.status === "uploaded") {
      yield* revalidateAccount(locale);
    }
    return outcome;
  },
  (effect, _file, locale) =>
    effect.pipe(Effect.mapError(mapAvatarActionError(locale)))
);

/**
 * Removes the signed-in customer's avatar and revalidates the account pages
 * once it is gone.
 */
const removeAvatarMutation = Effect.fn(
  function* (locale: Locale) {
    const { transport, preview } = yield* avatarBackend.pipe(
      Effect.mapError(() => unavailableError(locale))
    );
    const outcome =
      transport === "local" && preview === undefined
        ? yield* admitCurrentAvatarMutation.pipe(
            Effect.provide(avatarAdmissionLayer()),
            Effect.flatMap((account) =>
              removeAccountAvatar(account).pipe(
                Effect.provide(CustomerAvatarService.Live)
              )
            )
          )
        : yield* removeAvatarOverRpc(locale);
    if (outcome.status === "removed") {
      yield* revalidateAccount(locale);
    }
    return outcome;
  },
  (effect, locale) => effect.pipe(Effect.mapError(mapAvatarActionError(locale)))
);

/**
 * Signed parameters for the browser's direct upload to the media provider.
 * Only an RPC deployment issues them; the image never reaches this action.
 */
const prepareAvatarUploadMutation = Effect.fn(
  function* (locale: Locale) {
    const { transport } = yield* avatarBackend.pipe(
      Effect.mapError(() => unavailableError(locale))
    );
    if (transport === "local") return yield* unavailableError(locale);
    return yield* prepareAvatarUploadOverRpc(locale);
  },
  (effect, locale) => effect.pipe(Effect.mapError(mapAvatarActionError(locale)))
);

/**
 * Makes the browser's finished direct upload the customer's avatar and
 * revalidates the account pages once it is live.
 */
const commitAvatarUploadMutation = Effect.fn(
  function* (token: string, locale: Locale) {
    const { transport } = yield* avatarBackend.pipe(
      Effect.mapError(() => unavailableError(locale))
    );
    if (transport === "local") return yield* unavailableError(locale);
    const outcome = yield* commitAvatarUploadOverRpc(token, locale);
    if (outcome.status === "uploaded") {
      yield* revalidateAccount(locale);
    }
    return outcome;
  },
  (effect, _token, locale) =>
    effect.pipe(Effect.mapError(mapAvatarActionError(locale)))
);

const prepareCustomerAvatarUploadAction = defineWorkspaceAction(
  {
    operation: "account.prepare-avatar-upload",
    schema: avatarRemoveInputSchema,
    logInput: false,
  },
  (_input, { locale }) => prepareAvatarUploadMutation(locale)
);

const commitCustomerAvatarUploadAction = defineWorkspaceAction(
  {
    operation: "account.commit-avatar-upload",
    schema: avatarCommitInputSchema,
    logInput: false,
  },
  (input, { locale }) => commitAvatarUploadMutation(input.token, locale)
);

const uploadCustomerAvatarAction = defineWorkspaceAction(
  {
    operation: "account.upload-avatar",
    schema: avatarUploadInputSchema,
    logInput: false,
  },
  (input, { locale }) => uploadAvatarMutation(input.file, locale)
);

const removeCustomerAvatarAction = defineWorkspaceAction(
  {
    operation: "account.remove-avatar",
    schema: avatarRemoveInputSchema,
    logInput: false,
  },
  (_input, { locale }) => removeAvatarMutation(locale)
);

export const uploadCustomerAvatar: typeof uploadCustomerAvatarAction = async (
  ...args: Parameters<typeof uploadCustomerAvatarAction>
) => {
  "use server";
  return await uploadCustomerAvatarAction(...args);
};

export const removeCustomerAvatar: typeof removeCustomerAvatarAction = async (
  ...args: Parameters<typeof removeCustomerAvatarAction>
) => {
  "use server";
  return await removeCustomerAvatarAction(...args);
};

export const prepareCustomerAvatarUpload: typeof prepareCustomerAvatarUploadAction =
  async (...args: Parameters<typeof prepareCustomerAvatarUploadAction>) => {
    "use server";
    return await prepareCustomerAvatarUploadAction(...args);
  };

export const commitCustomerAvatarUpload: typeof commitCustomerAvatarUploadAction =
  async (...args: Parameters<typeof commitCustomerAvatarUploadAction>) => {
    "use server";
    return await commitCustomerAvatarUploadAction(...args);
  };
