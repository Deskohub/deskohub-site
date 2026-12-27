import "../shared/polyfills/temporal";

import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "@deskohub/workspace-backend/db/database-client";
import { CampaignTextMove } from "@deskohub/workspace-backend/features/email-campaigns/backend/campaign-text-move.service";
import {
  Config,
  Console,
  Data,
  Effect,
  Layer,
  Redacted,
  References,
} from "effect";
import { runStandaloneWorkspaceEffect } from "../shared/backend/standalone-workspace-effect";

/**
 * Moves the campaigns that still hold their own text to the Email Library,
 * once a production release is committed. Every release runs it: it does
 * nothing when there is nothing left to move, so it is safe to run again.
 *
 * It fails while any campaign still holds its own text, so a green run means
 * the move is complete. The output has counts and campaign IDs only.
 */
class CampaignTextMoveIncomplete extends Data.TaggedError(
  "CampaignTextMoveIncomplete"
)<{ readonly message: string }> {}

// The application's shared pool outlives its work, which would keep this
// process running; this one closes with the move.
const moveDatabase = Layer.effect(
  WorkspaceDatabase,
  Effect.map(databaseClient, WorkspaceDatabase.make)
).pipe(
  Layer.provide(
    Layer.unwrap(
      Effect.map(Config.Redacted("DATABASE_URL"), (url) =>
        databasePostgresLayer({
          connectionString: Redacted.value(url),
          maxConnections: 1,
        })
      )
    )
  )
);

await Effect.flatMap(CampaignTextMove, ({ run }) => run).pipe(
  Effect.tap(({ moved, remaining }) =>
    Console.log(
      `::notice title=Campaign texts::${moved} campaigns moved to the Email Library, ${remaining} left`
    )
  ),
  Effect.filterOrFail(
    ({ remaining }) => remaining === 0,
    ({ failed, remaining }) =>
      new CampaignTextMoveIncomplete({
        message: `${remaining} campaigns still hold their own text. Failed: ${failed.join(", ") || "none"}. Run this job again.`,
      })
  ),
  Effect.provide(CampaignTextMove.Default.pipe(Layer.provide(moveDatabase))),
  // A line per query would bury the counts and any failure.
  Effect.provideService(References.MinimumLogLevel, "Warn"),
  runStandaloneWorkspaceEffect("email-campaigns.move-texts")
);
