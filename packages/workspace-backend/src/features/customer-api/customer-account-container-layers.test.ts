import { expect, test } from "bun:test";
import { Layer } from "effect";

test("the container's account Layers build nothing when imported", async () => {
  // No provider is configured here: importing must not read configuration,
  // open a connection, or build any provider.
  const { CustomerAccountContainerLayers } = await import(
    "./customer-account-container-layers"
  );

  expect(Layer.isLayer(CustomerAccountContainerLayers)).toBe(true);
});
