import "@/shared/testing/workspace-test-env";

import { describe, test } from "bun:test";
import * as bookingBackend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { exerciseInstalledBooking } from "./preview-booking-journey.test-utils";

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "preview frontend application RPC on disposable Postgres",
  () => {
    test.each(["web", "native", "pwa"] as const)(
      "recovers a declined %s payment in place on an installed preview",
      (platform) =>
        exerciseInstalledBooking(platform, "declined", bookingBackend),
      120_000
    );
  }
);
