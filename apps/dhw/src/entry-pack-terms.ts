import { discoveryTools } from "@deskohub/workspace-ports";
import { Config, Duration, Effect, Schema } from "effect";
import { callPublicTool, usePublicApi } from "./public-api";

// dhw prints this English text to a terminal, and the selected Workspace may be
// any server. Only Latin text, its punctuation and currency signs pass, so
// nothing can be invisible, move the cursor or reverse the order of digits.
const PrintableText = Schema.String.check(
  Schema.isPattern(/[\p{L}\p{N}]/u),
  Schema.isPattern(
    /^[\u0020-\u007e\u00a0-\u00ac\u00ae-\u024f\u2000-\u200a\u2010-\u2027\u202f-\u205e\u20a0-\u20cf]*$/u
  )
);

const decodeOfferings = Schema.decodeUnknownEffect(
  Schema.Struct({ entry_pack_terms: PrintableText })
);

const defaultTimeout = Duration.seconds(15);

/** A setting that is no usable time limit never keeps the buyer from the link. */
const publicApiTimeout = Config.Duration("DHW_PUBLIC_API_TIMEOUT").pipe(
  Effect.filterOrFail(
    (timeout) => Duration.isFinite(timeout) && Duration.isPositive(timeout)
  ),
  Effect.orElseSucceed(() => defaultTimeout)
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
