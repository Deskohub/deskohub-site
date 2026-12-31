import "server-only";

import {
  AdminCustomerExportUnavailable,
  AdminReservationExportUnavailable,
  CallerAuthenticationUnavailable,
  CallerForbidden,
  CallerUnauthenticated,
} from "@deskohub/workspace-rpc";
import { Effect, Match } from "effect";
import { requireAdministratorAuthorization } from "@/features/administrators/server/administrator-authorization.server";
import { isLocale, type Locale } from "@/features/i18n";
import { getCurrentWorkspaceDate } from "@/features/reservation/reservation-date";
import {
  defineWorkspaceRoute,
  WorkspaceRouteFailure,
} from "@/shared/backend/workspace-route";
import { withAdministrationBackend } from "@/shared/rpc/administration-transport.server";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";
import { type CsvColumn, createCsvDownloadResponse } from "@/shared/utils/csv";
import {
  getSearchParamsRecord,
  type SearchParamsRecord,
} from "@/shared/utils/search-params";
import { administrationListSourceUnavailableCode } from "./list-export";
import { AdministrationListSourceUnavailableError } from "./provider-read-policy";

const sourceUnavailable = WorkspaceRouteFailure.unavailable(
  "Dotypos details for the export are unavailable.",
  administrationListSourceUnavailableCode
);

// An export that couldn't read Dotypos, here or on the Workspace backend,
// answers 503 with a stable code a client can explain; anything else is an
// internal failure.
const toExportFailure = Match.type<unknown>().pipe(
  Match.when(
    Match.instanceOf(AdministrationListSourceUnavailableError),
    sourceUnavailable
  ),
  Match.when(
    Match.instanceOf(AdminCustomerExportUnavailable),
    sourceUnavailable
  ),
  Match.when(
    Match.instanceOf(AdminReservationExportUnavailable),
    sourceUnavailable
  ),
  Match.orElse(WorkspaceRouteFailure.internal("The export failed."))
);

// Like the proxy and the pages, the export doesn't reveal itself to anyone
// but an administrator.
const notFound = (cause: unknown) =>
  new WorkspaceRouteFailure({
    statusCode: 404,
    publicMessage: "Not found",
    cause,
  });

// The paired API refused the caller or couldn't check them, or the request may
// no longer reach that API. The website's own guard answers all of these alike.
const toInstalledExportFailure = Match.type<unknown>().pipe(
  Match.whenOr(
    Match.instanceOf(CallerUnauthenticated),
    Match.instanceOf(CallerForbidden),
    Match.instanceOf(CallerAuthenticationUnavailable),
    { _tag: "PreviewBackendUnavailable", reason: "authorization" },
    notFound
  ),
  Match.orElse(toExportFailure)
);

/**
 * A GET route under `/[locale]/admin/<list>/export` that downloads every row
 * the list's filters match, read from the same search params as the list page,
 * as a CSV file with headers in the route locale. Anyone but an administrator
 * gets a 404. When Dotypos details are unavailable it answers 503 with code
 * `administration_list_source_unavailable`, and never a partial file.
 *
 * On an installed preview the paired API checks the caller and reads the rows.
 * A list without `installed` answers 404 there.
 */
export const defineAdministrationListExportRoute = <Row, E>({
  columns,
  installed,
  name,
  rows,
}: {
  readonly columns: (locale: Locale) => readonly CsvColumn<Row>[];
  /** Only the list's protected export. The API authenticates every call. */
  readonly installed?: (
    client: WorkspaceRpcClient,
    params: SearchParamsRecord
  ) => Effect.Effect<readonly Row[], unknown>;
  /** Names the operation and the file, such as `reservations`. */
  readonly name: string;
  readonly rows: (
    params: SearchParamsRecord,
    locale: Locale
  ) => Effect.Effect<readonly Row[], E>;
}) =>
  defineWorkspaceRoute(
    {
      operation: `administration.${name}-export`,
      cancellation: "interrupt-on-disconnect",
      caller: "client",
    },
    (
      request: Request,
      { params }: { readonly params: Promise<{ readonly locale: string }> }
    ) =>
      Effect.Do.pipe(
        Effect.bind("locale", () =>
          Effect.promise(() => params).pipe(
            Effect.map(({ locale }) => locale),
            Effect.filterOrFail(isLocale, () => notFound(undefined))
          )
        ),
        Effect.bind("rows", ({ locale }) => {
          const searchParams = getSearchParamsRecord(
            new URL(request.url).searchParams
          );
          if (installed && currentPreviewFrontendRequest() !== undefined) {
            return withAdministrationBackend(locale, (client) =>
              installed(client, searchParams)
            ).pipe(Effect.mapError(toInstalledExportFailure));
          }
          return requireAdministratorAuthorization.pipe(
            Effect.mapError(notFound),
            Effect.andThen(() =>
              rows(searchParams, locale).pipe(Effect.mapError(toExportFailure))
            )
          );
        }),
        Effect.map(({ locale, rows }) =>
          createCsvDownloadResponse({
            columns: columns(locale),
            filename: `${name}-${getCurrentWorkspaceDate()}.csv`,
            rows,
          })
        )
      )
  );
