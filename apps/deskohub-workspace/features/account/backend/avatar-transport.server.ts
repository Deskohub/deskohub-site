import "server-only";

import { CustomerAvatarUnavailableError } from "@deskohub/workspace-backend/features/account/backend/customer-avatar-storage";
import { AvatarUnavailable } from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import type { Locale } from "@/features/i18n";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { avatarBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import { AccountFeatureWithheldError } from "./account-feature-withheld";
import { AccountAvatarReleaseGate } from "./account-release-gates";
import { accountFailure } from "./account-transport.server";

/**
 * Whether this deployment's browsers upload avatars straight to the media
 * provider: only over RPC, which never carries image bytes. A transport that
 * can't be resolved also answers direct, so its mutations fail as
 * unavailable instead of falling back to the local path.
 */
export const avatarUploadsDirectly = avatarBackend.pipe(
  Effect.map(({ transport }) => transport !== "local"),
  Effect.orElseSucceed(() => true)
);

/** The refusal the backend classified, as the local avatar path raises it. */
const avatarFailure = (error: { readonly _tag: string }) => {
  if (error instanceof AvatarUnavailable) {
    return error.reason === "withheld"
      ? new AccountFeatureWithheldError({ feature: "avatars" })
      : new CustomerAvatarUnavailableError({});
  }
  if (
    error instanceof AccountFeatureWithheldError ||
    error instanceof CustomerAvatarUnavailableError
  ) {
    return error;
  }
  return accountFailure(error);
};

/** Runs one avatar RPC as the signed-in customer, with the release decision. */
type WorkspaceRpcClient = Parameters<
  Parameters<typeof withWorkspaceRpcClient>[2]
>[0];

const callAvatar = <A, E extends { readonly _tag: string }>(
  locale: Locale,
  use: (released: boolean, client: WorkspaceRpcClient) => Effect.Effect<A, E>
) =>
  Effect.gen(function* () {
    const { preview } = yield* avatarBackend;
    const released = yield* AccountAvatarReleaseGate.isOpen;
    const headers = yield* currentRequestHeaders;
    return yield* withWorkspaceRpcClient(
      RequestCaller.customer(headers, locale),
      preview,
      (client) => use(released, client),
      "protected-reservation"
    );
  }).pipe(Effect.mapError(avatarFailure));

/** Signed upload parameters for the browser's direct upload. */
export const prepareAvatarUploadOverRpc = (locale: Locale) =>
  callAvatar(locale, (released, client) =>
    client.prepareAvatarUpload({ released })
  );

/** Makes the browser's finished upload the account's avatar. */
export const commitAvatarUploadOverRpc = (token: string, locale: Locale) =>
  callAvatar(locale, (released, client) =>
    client.commitAvatarUpload({ released, token })
  ).pipe(Effect.map(({ result }) => result));

/** Removes the account's avatar through the backend. */
export const removeAvatarOverRpc = (locale: Locale) =>
  callAvatar(locale, (released, client) =>
    client.removeAvatar({ released })
  ).pipe(Effect.map(({ result }) => result));
