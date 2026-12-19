// The trusted controller observes the ID returned by GitHub. A later
// workflow attempt cannot substitute its own ID or a matching title.
import { isDeepStrictEqual } from "node:util";
import { evidenceDigest } from "./inventory-evidence.mjs";
import { readPreviewDispatch } from "./preview-dispatch-journal.mjs";
import { readPreviewRunStart } from "./preview-run-start-journal.mjs";

// A record at the run key and the original request must agree on every
// immutable field. Neither record may have been replaced, even byte for byte.
export async function confirmedPreviewRun(journal) {
  const started = await readPreviewRunStart(journal);
  if (!started || Date.parse(started.createdAt) > Date.now()) return;
  const { entry } = started;
  const requested = await readPreviewDispatch({ ...journal, historyDigest: entry.history_digest });
  if (!requested || requested.generation !== entry.intent_generation ||
      requested.entry.run_id === entry.e2e_run_id || evidenceDigest(requested.entry) !== entry.intent_digest ||
      Date.parse(requested.createdAt) > Date.parse(entry.observed_at)) return;
  if (isDeepStrictEqual(started, await readPreviewRunStart(journal))) return { requested, started };
}
