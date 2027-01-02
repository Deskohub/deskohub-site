import "@/shared/testing/workspace-test-env";

import { describe, test } from "bun:test";
import * as bookingBackend from "@deskohub/workspace-backend/features/checkout/preview-booking.test-utils";
import { exerciseInstalledBooking } from "./preview-booking-journey.test-utils";

describe.skipIf(!process.env.WORKSPACE_TEST_DATABASE_URL)(
  "preview frontend application invoice RPC on disposable Postgres",
  () => {
    test.each(["web", "native", "pwa"] as const)(
      "issues, serves and cancels a %s invoice across two installed previews",
      (platform) =>
        exerciseInstalledBooking(platform, "approved", bookingBackend, {
          invoice: "requested",
        }),
      120_000
    );
  }
);
