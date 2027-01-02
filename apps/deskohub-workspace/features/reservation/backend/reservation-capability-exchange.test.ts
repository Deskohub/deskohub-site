import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import { createReservationAccessToken } from "@deskohub/workspace-backend/features/reservation/backend/reservation-access-token";
import { BackendUnavailable } from "@deskohub/workspace-rpc";
import { Effect } from "effect";
import { NextRequest } from "next/server";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";

const logs = captureWorkspaceLogs();
// Set to answer for the backend a deployment asks over RPC.
let backendAnswer: Effect.Effect<never, unknown> | undefined;
const preview = await import("@/shared/rpc/workspace-backend-preview.server");
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...preview,
  capabilitiesBackend: Effect.sync(() => ({
    transport: backendAnswer ? "rpc" : "local",
  })),
}));
const rpcClient = await import("@/shared/rpc/workspace-rpc-client.server");
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcClient,
  withWorkspaceRpcClient: () => backendAnswer,
}));

const { exchangeReservationCapability } = await import(
  "./reservation-capability-exchange"
);

const origin = "https://workspace.example";
const locale = "de-DE";
const orderId = workspaceReservationIdSchema.make("synthetic-order");
const token = Effect.runSync(createReservationAccessToken({ orderId, locale }));
const brokenToken = token.slice(0, -6);

const open = (
  path: string,
  accept = "text/html,application/xhtml+xml,*/*;q=0.8"
) =>
  exchangeReservationCapability(
    new NextRequest(`${origin}/${locale}/reservation/${path}`, {
      headers: { accept },
    }),
    locale
  );

beforeEach(() => {
  backendAnswer = undefined;
  logs.reset();
});

describe("a reservation link that doesn't work", () => {
  test.each([
    [`access/${orderId}?accessToken=${brokenToken}`, "booking"],
    [`access/${orderId}?accessToken=`, "booking"],
    [`status/${orderId}?accessToken=${brokenToken}`, "booking"],
    [`invoice/${orderId}?accessToken=${brokenToken}`, "invoice"],
    [`access/${orderId}?invitationToken=${brokenToken}`, "invitation"],
    [`access/${orderId}?passAccessToken=${brokenToken}`, "pass"],
    // The token is fine, but for a different booking.
    [`access/other-order?accessToken=${token}`, "booking"],
  ])(
    "opens a page that names only what it was for (%#)",
    async (path, kind) => {
      const response = await open(path);

      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(
        `${origin}/${locale}/link-problem/${kind}`
      );
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.cookies.getAll()).toEqual([]);
      expect(
        JSON.stringify(logs.records().map(({ body }) => body))
      ).not.toContain(brokenToken);
    }
  );

  test("keeps the bare answer for a program", async () => {
    for (const accept of ["*/*", "application/json", "text/markdown"]) {
      const response = await open(
        `access/${orderId}?accessToken=${brokenToken}`,
        accept
      );
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("");
    }
  });
});

describe.each([
  [
    "is unreachable",
    Effect.fail(new BackendUnavailable({ reason: "transport" })),
  ],
  ["crashes", Effect.die(new Error("Synthetic signing keys missing"))],
])("a reservation link while the backend %s", (_, answer) => {
  beforeEach(() => {
    backendAnswer = answer;
  });
  const link = `access/${orderId}?accessToken=${token}`;

  test("asks the person to try the same address again", async () => {
    const response = await open(link);

    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const page = await response.text();
    expect(page).toContain(`<html lang="${locale}">`);
    expect(page).toContain('href=""');
    expect(page).toContain(`href="/${locale}/contact"`);
    expect(page).not.toContain("<script");
    expect(page).not.toContain(token);
    expect(page).not.toContain(orderId);
  });

  test("is logged once without the link", async () => {
    await open(link);

    const records = logs.records().map(({ body }) => JSON.stringify(body));
    expect(
      records.filter((record) =>
        record.includes("reservation_link_exchange_unavailable")
      )
    ).toHaveLength(1);
    expect(records.join()).not.toContain(token);
  });

  test("keeps the bare answer for a program", async () => {
    expect((await open(link, "*/*")).status).toBe(404);
  });
});
