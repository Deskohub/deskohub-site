import "server-only";

import { Effect, type Layer } from "effect";
import type { Locale } from "@/features/i18n";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import type { AccountDataExportAuthority } from "./backend/account-data-export.service";
import { authorizeAccountDataExportWithTransport } from "./backend/account-data-export-transport.server";

/**
 * Whether the legal page offers the signed-in session its data archive:
 * exactly when the export route would serve it. A refusal, an unreadable
 * authority, and any other failure, such as an authority or runtime that
 * can't be built, offer nothing. Over RPC the Workspace backend answers.
 */
export const getAccountDataExportAvailability = (
  locale: Locale,
  authority?: Layer.Layer<AccountDataExportAuthority, unknown>
): Promise<boolean> =>
  authorizeAccountDataExportWithTransport(authority).pipe(
    Effect.as(true),
    // An unreadable authority already logged its fixed code.
    Effect.catchTags({
      AccountDataExportUnavailableError: () => Effect.succeed(false),
      AccountDataExportLoadError: () => Effect.succeed(false),
    }),
    Effect.annotateLogs({ locale }),
    runWorkspaceEffectOrElse("account.data-export.availability", {
      boundary: "page",
      failureCode: "account.data-export.availability",
      orElse: () => false,
    })
  );
