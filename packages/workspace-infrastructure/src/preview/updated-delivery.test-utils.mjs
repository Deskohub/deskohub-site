import { afterUpdatedDrain } from "./updated-queue-removal.test-utils.mjs";
import { deliveryFixture } from "./delivery-progress.test-utils.mjs";

// Exercise the real delivery controller and Alchemy state over the same
// retained revisions and images produced by the update simulation.
export const updatedDelivery = async (merged = true) => {
  const current = await afterUpdatedDrain(merged);
  const { mock, journals } = current;
  return deliveryFixture({mock, journals, closed: async () => current}, 1, merged);
};
