import { deliveryFixture } from "./delivery-progress.test-utils.mjs";
import { installedShutdown } from "./installed-shutdown.test-utils.mjs";

export async function installedRetirement(merged = true, world = installedShutdown(), number = 1) {
  const installation = await world.start(number);
  await installation.drain();
  const closed = await installation.remove(merged);
  const fixture = await deliveryFixture({
    mock: world.sandbox,
    journals: world.journals,
    retained: true,
    closed: async () => closed,
  }, number, merged);
  const record = installation.installation;
  return { ...fixture, world, record,
    options: { ...fixture.options, recordRetirementAccess: record.retirementAccess } };
}
