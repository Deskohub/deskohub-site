import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import {
  appendCustomerProvisioningMarker,
  customerProvisioningIds,
  hasCustomerProvisioningMarker,
  isCustomerProvisioningId,
} from "./customer-provisioning-marker";
import { DotyposCustomerSchema } from "./types";

const provisioningId = "018f4f2a-7b6c-7abc-8def-0123456789ab";
const marker = `Deskohub Workspace provisioning ID: ${provisioningId}`;

const customer = (internalNote: string | null) =>
  Schema.decodeUnknownSync(DotyposCustomerSchema)({
    id: "customer-id",
    _cloudId: "cloud-id",
    points: null,
    flags: "0",
    display: true,
    deleted: false,
    internalNote,
  });

describe("customer provisioning markers", () => {
  test("appends one exact marker line and preserves existing notes", () => {
    expect(
      appendCustomerProvisioningMarker(
        "Staff note\nAnother note",
        provisioningId
      )
    ).toBe(`Staff note\nAnother note\n${marker}`);
    expect(
      appendCustomerProvisioningMarker("Staff note\n", provisioningId)
    ).toBe(`Staff note\n${marker}`);
    expect(
      appendCustomerProvisioningMarker(`${marker}\nStaff note`, provisioningId)
    ).toBe(`${marker}\nStaff note`);
    expect(appendCustomerProvisioningMarker(null, provisioningId)).toBe(marker);
  });

  test("parses unique UUID markers from exact note lines only", () => {
    const ids = customerProvisioningIds(
      customer(
        [
          "Staff note",
          marker.toUpperCase(),
          marker,
          "prefix Deskohub Workspace provisioning ID: 018f4f2a-7b6c-7abc-8def-0123456789ab",
          "Deskohub Workspace provisioning ID: not-a-uuid",
          "Deskohub Workspace provisioning ID: 018f4f2a-7b6c-7abc-cdef-0123456789ab",
        ].join("\n")
      )
    );

    expect(ids).toEqual([provisioningId]);
    expect(
      hasCustomerProvisioningMarker(customer(marker), provisioningId)
    ).toBe(true);
    expect(
      hasCustomerProvisioningMarker(
        customer(marker),
        provisioningId.toUpperCase()
      )
    ).toBe(true);
    expect(hasCustomerProvisioningMarker(customer(marker), "invalid")).toBe(
      false
    );
  });

  test("accepts UUID versions supported by the marker contract", () => {
    expect(isCustomerProvisioningId(provisioningId)).toBe(true);
    expect(
      isCustomerProvisioningId("018f4f2a-7b6c-9abc-8def-0123456789ab")
    ).toBe(false);
    expect(
      isCustomerProvisioningId("018f4f2a-7b6c-7abc-cdef-0123456789ab")
    ).toBe(false);
  });
});
