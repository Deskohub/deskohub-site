import { discoveryTools } from "@deskohub/workspace-ports";
import { Effect, Schema } from "effect";
import { callPublicTool, usePublicApi } from "./public-api";

const decodeOfferings = Schema.decodeUnknownEffect(
  Schema.Struct({ entry_pack_terms: Schema.NonEmptyString })
);

/**
 * What the selected Workspace tells an Entry pack buyer right now. An
 * installed version can't know the current figures, so without an answer,
 * also from a Workspace that doesn't sell packs, it sends the buyer to the
 * page for them.
 */
export const readEntryPackTerms = usePublicApi((client, signal) =>
  callPublicTool(
    client,
    { name: discoveryTools.offerings, arguments: {} },
    signal
  )
).pipe(
  Effect.flatMap(({ structuredContent }) => decodeOfferings(structuredContent)),
  Effect.map(({ entry_pack_terms }) => entry_pack_terms),
  Effect.timeout("15 seconds"),
  Effect.orElseSucceed(
    () =>
      "The packs' current price, validity and booking rule aren't available right now. Check them on the page before paying."
  )
);
