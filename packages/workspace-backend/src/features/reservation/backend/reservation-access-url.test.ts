import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { reservationAccessTokenSchema } from "@deskohub/workspace-rpc";
import {
  getReservationAccessPath,
  getReservationInvoicePath,
} from "./reservation-access-url";

const accessToken = reservationAccessTokenSchema.make("signed-access-token");
const orderId = workspaceReservationIdSchema.make("reservation-id");

describe("reservation access URL", () => {
  // The path builders read the deployment stage from the process environment.
  const previousVercelEnv = process.env.VERCEL_ENV;
  beforeAll(() => {
    process.env.VERCEL_ENV = "development";
  });
  afterAll(() => {
    if (previousVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = previousVercelEnv;
  });

  test("builds the localized protected access path", () => {
    expect(
      getReservationAccessPath({
        locale: "en-US",
        orderId,
        accessToken,
      })
    ).toBe(
      "/en-US/reservation/access/reservation-id?accessToken=signed-access-token"
    );
  });

  test("builds the invoice path with the same capability", () => {
    expect(
      getReservationInvoicePath({
        locale: "en-US",
        orderId,
        accessToken,
      })
    ).toBe(
      "/en-US/reservation/invoice/reservation-id?accessToken=signed-access-token"
    );
  });
});
