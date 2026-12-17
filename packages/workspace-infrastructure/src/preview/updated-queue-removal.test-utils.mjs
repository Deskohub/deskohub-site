import {setTimeout as untilClosure} from "node:timers/promises";
import { preparingShutdown } from "./updated-shutdown.test-utils.mjs";
import { removingQueues } from "./preview-queue-removal.test-utils.mjs";

export const afterUpdatedDrain = async (merged = true, prior) => {
  const clean=await preparingShutdown(prior);
  const current=clean();
  await current.drain();
  current.close(merged);
  // Do not backdate the drain across a published change. GitHub only
  // records closure to seconds, so enter a later second before cleanup.
  await untilClosure(Math.max(0,Date.parse(current.pr.closed_at)+1-Date.now()));
  return removingQueues(current,current.mock,current.journals,"synthetic-updated-queue-journal");
};
