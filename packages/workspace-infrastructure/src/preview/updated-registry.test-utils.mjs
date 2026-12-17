import { changeFixture } from "./preview-change.test-utils.mjs";
import { drainedForChange } from "./preview-change-handoff.test-utils.mjs";
import { registryFixture, registrySuite } from "./registry-finalization.test-utils.mjs";
import { afterUpdatedDrain } from "./updated-queue-removal.test-utils.mjs";

// Create the real provider's synthetic registry row before the first
// rollout. Keep a second PR's repository alongside it throughout cleanup.
export async function updatedRegistry(merged = true) {
  const fixture = changeFixture();
  const {registry} = await registrySuite([1, 2], fixture);
  const prior = await drainedForChange({fixture});
  const current = await afterUpdatedDrain(merged, prior);
  const active = { ...fixture, journals:current.journals, closed: async () => current };
  return registryFixture({merged,ready:{active,registry}});
}
