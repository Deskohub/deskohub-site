import { Effect, Option, Schema } from "effect";
import { requireAdministratorAuthorization } from "@/features/administrators/server/administrator-authorization.server";
import { isLocale } from "@/features/i18n";
import { adminPassListInput } from "@/features/passes/admin/pass-list-contract";
import { listAdministrationPasses } from "@/features/passes/admin/pass-reads-transport.server";
import {
  CoworkPassesReleaseGate,
  CoworkPassesReleaseGateForRun,
} from "@/features/passes/backend/cowork-passes-release-gate";
import {
  defineWorkspaceRoute,
  WorkspaceRouteFailure,
} from "@/shared/backend/workspace-route";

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
    yield* requireAdministratorAuthorization.pipe(Effect.mapError(notFound));
    const open = yield* CoworkPassesReleaseGate.isOpen.pipe(
      Effect.provide(CoworkPassesReleaseGateForRun)
    );
    if (!open) return yield* notFound();
    const body: unknown = yield* Effect.tryPromise({
      try: () => request.json(),
      catch: invalidSearch,
    });
    const input = Schema.decodeUnknownOption(adminPassListInput)(body);
    if (Option.isNone(input)) return yield* invalidSearch();

    const result = yield* listAdministrationPasses(locale, input.value).pipe(
      Effect.mapError(
        () =>
          new WorkspaceRouteFailure({
            statusCode: 503,
            publicMessage: "Pass search is unavailable.",
          })
      )
    );
    return Response.json(result, {
      headers: { "cache-control": "private, no-store", vary: "Cookie" },
    });
  })
);
