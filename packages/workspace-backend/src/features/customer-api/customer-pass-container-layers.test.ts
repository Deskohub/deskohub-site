import { describe, expect, test } from "bun:test";
import { Layer } from "effect";

describe("CustomerPassContainerLayers", () => {
  test("loads without provider configuration or side effects", async () => {
    const { CustomerPassContainerLayers } = await import(
      "./customer-pass-container-layers"
    );

    expect(Layer.isLayer(CustomerPassContainerLayers)).toBe(true);
  });
});
