import { waitForPreviewClosure } from "./preview-drain.test-utils.mjs";
import { preparingShutdown } from "./updated-shutdown.test-utils.mjs";
import { removingQueues } from "./preview-queue-removal.test-utils.mjs";

export const afterUpdatedDrain = async (merged = true, prior) => {
  const clean=await preparingShutdown(prior);
  const current=clean();
  await current.drain();
  current.close(merged);
  // Do not backdate the drain across a published change. GitHub only
  // records closure to seconds, so enter a later second before cleanup.
  await waitForPreviewClosure(current.pr);
  return removingQueues(current,current.mock,current.journals,"synthetic-updated-queue-journal");
};
