import { discoveryTools } from "@deskohub/workspace-ports";
import { Config, Duration, Effect, Schema } from "effect";
import { callPublicTool, usePublicApi } from "./public-api";

// dhw prints this text to a terminal, and the selected Workspace may be any
// server: it must say something and hold no control character (C0, DEL, C1).
const PrintableText = Schema.String.check(
  Schema.isPattern(/[\p{L}\p{N}]/u),
  Schema.isPattern(/^\P{Cc}*$/u)
);

const decodeOfferings = Schema.decodeUnknownEffect(
  Schema.Struct({ entry_pack_terms: PrintableText })
);

const publicApiTimeout = Config.Duration("DHW_PUBLIC_API_TIMEOUT").pipe(
  Config.withDefault(Duration.seconds(15))
);

/**
 * What the selected Workspace tells an Entry pack buyer right now. An
 * installed version can't know the current figures, so without a usable
 * answer, also from a Workspace that doesn't sell packs, it sends the buyer
 * to the page for them.
 */
export const readEntryPackTerms = Effect.flatMap(publicApiTimeout, (timeout) =>
  usePublicApi((client, signal) =>
    callPublicTool(
      client,
      { name: discoveryTools.offerings, arguments: {} },
      signal
    )
  ).pipe(
    Effect.flatMap(({ structuredContent }) =>
      decodeOfferings(structuredContent)
    ),
    Effect.map(({ entry_pack_terms }) => entry_pack_terms),
    Effect.timeout(timeout),
    Effect.orElseSucceed(
      () =>
        "The packs' current price, validity and booking rule aren't available right now. Check them on the page before paying."
    )
  )
);
