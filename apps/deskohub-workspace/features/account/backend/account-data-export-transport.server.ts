import "server-only";

import {
  type AccountDataExportLoadError,
  AccountDataExportRecords,
  AccountDataExportUnavailableError,
  failAccountDataExportLoad,
} from "@deskohub/workspace-backend/features/account/backend/account-data-export-records";
import {
  AccountDataExportLoadFailed,
  AccountDataExportUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { isCustomerAccountAccessDenial } from "@/features/account/customer-account";
import { defaultLocale } from "@/features/i18n";
import { currentRequestHeaders } from "@/shared/backend/workspace-request-context";
import { accountBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import {
  type AccountDataExportAuthority,
  AccountDataExportService,
  accountDataExportAuthorityLive,
  authorizeAccountDataExport,
} from "./account-data-export.service";
import { accountFailure } from "./account-transport.server";

/**
 * The backend's answer as the local export fails. A refused caller or
 * account is unavailable; a transport or other failure couldn't read the
 * account's authority.
 */
const exportFailure = (error: {
  readonly _tag: string;
}): Effect.Effect<
  never,
  AccountDataExportUnavailableError | AccountDataExportLoadError
> => {
  if (error instanceof AccountDataExportLoadFailed) {
    return failAccountDataExportLoad(error.code, error.kind);
  }
  if (error instanceof AccountDataExportUnavailable) {
    return Effect.fail(new AccountDataExportUnavailableError());
  }
  return isCustomerAccountAccessDenial(accountFailure(error))
    ? Effect.fail(new AccountDataExportUnavailableError())
    : failAccountDataExportLoad("account.authority", "unreadable");
};

/** The instant the backend read the export at; unreadable fails the archive. */
const readGeneratedAt = (generatedAt: string) =>
  Effect.try({
    try: () => Temporal.Instant.from(generatedAt),
    catch: () => "archive" as const,
  }).pipe(
    Effect.catch(() => failAccountDataExportLoad("archive", "unreadable"))
  );

/**
 * The signed-in customer's export from the Workspace backend, which
 * authorizes the call. The export doesn't depend on the locale.
 */
const remoteAccountDataExportRecords = (
  preview: Effect.Success<typeof accountBackend>["preview"]
) =>
  AccountDataExportRecords.of({
    snapshot: Effect.flatMap(currentRequestHeaders, (headers) =>
      withWorkspaceRpcClient(
        RequestCaller.customer(headers, defaultLocale),
        preview,
        (client) => client.accountDataExport(),
        "protected-reservation"
      )
    ).pipe(
      Effect.catch(exportFailure),
      Effect.flatMap(({ generatedAt, sections }) =>
        Effect.map(readGeneratedAt(generatedAt), (instant) => ({
          generatedAt: instant,
          sections,
        }))
      )
    ),
  });

/**
 * Whether the signed-in session may export its data, over
 * `WORKSPACE_ACCOUNT_TRANSPORT`: the website's own authority locally, else
 * the Workspace backend's, which reads it without touching any export
 * section. Fails as the export would.
 */
export const authorizeAccountDataExportWithTransport = (
  authority: Layer.Layer<
    AccountDataExportAuthority,
    unknown
  > = accountDataExportAuthorityLive
) =>
  Effect.flatMap(accountBackend, ({ transport, preview }) =>
    transport === "local"
      ? authorizeAccountDataExport.pipe(
          Effect.asVoid,
          Effect.provide(authority)
        )
      : Effect.flatMap(currentRequestHeaders, (headers) =>
          withWorkspaceRpcClient(
            RequestCaller.customer(headers, defaultLocale),
            preview,
            (client) => client.accountDataExportAvailability(),
            "protected-reservation"
          )
        ).pipe(Effect.catch(exportFailure))
  );

/**
 * The archive over `WORKSPACE_ACCOUNT_TRANSPORT`: the website's own modules
 * locally, else the Workspace backend's export, packed here either way.
 */
export const AccountDataExportServiceWithTransport = Layer.unwrap(
  Effect.map(accountBackend, ({ transport, preview }) =>
    transport === "local"
      ? AccountDataExportService.Live
      : AccountDataExportService.FromRecords.pipe(
          Layer.provide(
            Layer.succeed(
              AccountDataExportRecords,
              remoteAccountDataExportRecords(preview)
            )
          )
        )
  )
);
