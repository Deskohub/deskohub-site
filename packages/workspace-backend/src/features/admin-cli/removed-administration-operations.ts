import { CliServiceUnavailable } from "@deskohub/workspace-admin-api";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";

const answerRemovedOperation = HttpServerResponse.schemaJson(
  CliServiceUnavailable
)(
  new CliServiceUnavailable({
    message:
      "This command was removed because its one-time repair is finished. Run `dhw update`, or install dhw again if your version is 1.41.0 or older.",
  }),
  { status: 503 }
).pipe(Effect.orDie);

/**
 * Answers operations that released `dhw` binaries still offer as commands
 * with `CliServiceUnavailable`, which each of them decodes and prints. An
 * unrouted path would leave them with a generic request failure. It runs
 * nothing, so it needs no session.
 */
export const RemovedAdministrationOperations = Layer.mergeAll(
  HttpRouter.add(
    "POST",
    "/api/v1/cli/administrators/legacy-backfill",
    answerRemovedOperation
  ),
  HttpRouter.add(
    "POST",
    "/api/v1/cli/reservations/product-details-backfill",
    answerRemovedOperation
  )
);
