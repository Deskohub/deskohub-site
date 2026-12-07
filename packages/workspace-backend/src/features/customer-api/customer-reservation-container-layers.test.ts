import { describe, expect, test } from "bun:test";
import { Layer } from "effect";

describe("CustomerReservationContainerLayers", () => {
  test("loads without provider configuration and builds nothing on import", async () => {
    const { CustomerReservationContainerLayers } = await import(
      "./customer-reservation-container-layers"
    );

    expect(Layer.isLayer(CustomerReservationContainerLayers)).toBe(true);
  });
});
