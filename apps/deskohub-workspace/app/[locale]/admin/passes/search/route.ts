import { Effect, Option, Schema } from "effect";
import { installedAdministrationRouteFailure } from "@/features/administrators/server/administration-route-failure.server";
import { requireAdministratorAuthorization } from "@/features/administrators/server/administrator-authorization.server";
import { isLocale } from "@/features/i18n";
import { adminPassListInput } from "@/features/passes/admin/pass-list-contract";
import {
  listAdministrationPasses,
  listAdministrationPassesFromBackend,
  readAdministrationPassAvailability,
} from "@/features/passes/admin/pass-reads-transport.server";
import {
  CoworkPassesReleaseGate,
  CoworkPassesReleaseGateForRun,
} from "@/features/passes/backend/cowork-passes-release-gate";
import {
  defineWorkspaceRoute,
  WorkspaceRouteFailure,
} from "@/shared/backend/workspace-route";
import { withAdministrationBackend } from "@/shared/rpc/administration-transport.server";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import type { WorkspaceRpcClient } from "@/shared/rpc/workspace-rpc-client.server";

const notFound = () =>
  new WorkspaceRouteFailure({
    statusCode: 404,
    publicMessage: "Not found.",
  });

const invalidSearch = () =>
  new WorkspaceRouteFailure({
    statusCode: 400,
    publicMessage: "Invalid pass search.",
  });

const searchUnavailable = () =>
  new WorkspaceRouteFailure({
    statusCode: 503,
    publicMessage: "Pass search is unavailable.",
  });

const installedSearchFailure = installedAdministrationRouteFailure(
  notFound,
  (cause) =>
    cause instanceof WorkspaceRouteFailure ? cause : searchUnavailable()
);

const parseSearch = Effect.fnUntraced(function* (request: Request) {
  const body: unknown = yield* Effect.tryPromise({
    try: () => request.json(),
    catch: invalidSearch,
  });
  const input = Schema.decodeUnknownOption(adminPassListInput)(body);
  if (Option.isNone(input)) return yield* invalidSearch();
  return input.value;
});

export const POST = defineWorkspaceRoute(
  {
    operation: "administration.passes-search",
    cancellation: "interrupt-on-disconnect",
    caller: "client",
  },
  Effect.fnUntraced(function* (
    request: Request,
    { params }: { readonly params: Promise<{ readonly locale: string }> }
  ) {
    const { locale } = yield* Effect.promise(() => params);
    if (!isLocale(locale)) return yield* notFound();
    const result = yield* currentPreviewFrontendRequest() !== undefined
      ? withAdministrationBackend(
          locale,
          Effect.fnUntraced(function* (client: WorkspaceRpcClient) {
            if (!(yield* readAdministrationPassAvailability(client))) {
              return yield* notFound();
            }
            return yield* listAdministrationPassesFromBackend(
              client,
              yield* parseSearch(request)
            );
          })
        ).pipe(Effect.mapError(installedSearchFailure))
      : Effect.gen(function* () {
          yield* requireAdministratorAuthorization.pipe(
            Effect.mapError(notFound)
          );
          const open = yield* CoworkPassesReleaseGate.isOpen.pipe(
            Effect.provide(CoworkPassesReleaseGateForRun)
          );
          if (!open) return yield* notFound();
          return yield* listAdministrationPasses(
            locale,
            yield* parseSearch(request)
          ).pipe(Effect.mapError(searchUnavailable));
        });
    return Response.json(result, {
      headers: { "cache-control": "private, no-store", vary: "Cookie" },
    });
  })
);
