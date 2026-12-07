import "server-only";

import {
  type AccountDataExportLoadError,
  AccountDataExportRecords,
  type AccountDataExportSectionJson,
  type AccountDataExportSnapshot,
  AccountDataExportUnavailableError,
  failAccountDataExportLoad,
} from "@deskohub/workspace-backend/features/account/backend/account-data-export-records";
import {
  AccountDataExportLoadFailed,
  AccountDataExportUnavailable,
  type AccountDataExportSnapshot as AccountDataExportWireSnapshot,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { accountDataExportSections } from "@/features/account/account-data-export-sections";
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

type WireSnapshot = typeof AccountDataExportWireSnapshot.Type;

/** Whether the backend sent every section the archive packs. */
const hasEverySection = (
  sections: WireSnapshot["sections"]
): sections is AccountDataExportSectionJson =>
  accountDataExportSections.every(({ path }) => sections[path] !== undefined);

/**
 * The backend's export as the archive packs it. A backend of an earlier
 * release omits the newer sections and the PDF documents; its answer fails
 * the archive instead of packing an incomplete one.
 */
const readRemoteSnapshot = ({
  generatedAt,
  sections,
  documents,
}: WireSnapshot): Effect.Effect<
  AccountDataExportSnapshot,
  AccountDataExportLoadError
> =>
  documents !== undefined && hasEverySection(sections)
    ? Effect.map(readGeneratedAt(generatedAt), (instant) => ({
        generatedAt: instant,
        sections,
        documents,
      }))
    : failAccountDataExportLoad("archive", "unreadable");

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
      Effect.flatMap(readRemoteSnapshot)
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
