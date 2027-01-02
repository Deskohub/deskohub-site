import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { DotyposReservationIdSchema } from "@deskohub/dotypos";
import { Effect, Exit } from "effect";
import { withInstantSleepsAroundFetch } from "@/shared/testing/workspace-test-clock.test-utils";
import { cancelDotyposReservation } from "./dotypos";
import { makeLocalDotyposConfig } from "./dotypos.test-utils";

const cancelWithDeleteDrops = async (input: {
  readonly appliedOnDrop: boolean;
  readonly dropDeletes: number;
  readonly dropStatusReads?: boolean;
}) => {
  const reservationId = "555000111";
  const requests: string[] = [];
  let remainingDeleteDrops = input.dropDeletes;
  let status: "CONFIRMED" | "CANCELLED" = "CONFIRMED";

  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://dotypos.test").pathname;
    requests.push(`${request.method} ${path}`);

    if (path === "/signin/token") {
      response.writeHead(200, {
        connection: "close",
        "content-type": "application/json",
      });
      response.end('{"accessToken":"access-token"}');
      return;
    }

    if (request.method === "DELETE") {
      if (remainingDeleteDrops > 0) {
        remainingDeleteDrops -= 1;
        if (input.appliedOnDrop) status = "CANCELLED";
        request.socket.destroy();
        return;
      }
      status = "CANCELLED";
      response.writeHead(200, {
        connection: "close",
        "content-type": "application/json",
      });
      response.end("{}");
      return;
    }

    if (
      request.method === "GET" &&
      path === `/clouds/cloud-id/reservations/${reservationId}`
    ) {
      if (input.dropStatusReads) {
        request.socket.destroy();
        return;
      }
      response.writeHead(200, {
        connection: "close",
        "content-type": "application/json",
      });
      response.end(
        JSON.stringify({
          id: reservationId,
          _branchId: "11111111",
          _cloudId: "cloud-id",
          startDate: "2099-01-01T10:00:00.000Z",
          endDate: "2099-01-01T12:00:00.000Z",
          seats: "1",
          status,
        })
      );
      return;
    }

    response.writeHead(404, { connection: "close" });
    response.end();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    assert(address && typeof address === "object");
    const exit = await Effect.runPromiseExit(
      cancelDotyposReservation(
        makeLocalDotyposConfig(address.port),
        DotyposReservationIdSchema.make(reservationId)
      ).pipe(withInstantSleepsAroundFetch)
    );
    return { requests, succeeded: Exit.isSuccess(exit) };
  } finally {
    server.closeAllConnections();
    server.close();
  }
};

test("a clean-up settles a dropped DELETE that already cancelled the reservation", async () => {
  const result = await cancelWithDeleteDrops({
    appliedOnDrop: true,
    dropDeletes: 1,
  });

  expect(result.succeeded).toBe(true);
  expect(
    result.requests.filter((request) => request.startsWith("DELETE "))
  ).toHaveLength(1);
  expect(
    result.requests.filter((request) => request.startsWith("GET "))
  ).toHaveLength(1);
});

test("a clean-up retries a dropped DELETE when the reservation is still active", async () => {
  const result = await cancelWithDeleteDrops({
    appliedOnDrop: false,
    dropDeletes: 1,
  });

  expect(result.succeeded).toBe(true);
  expect(
    result.requests.filter((request) => request.startsWith("DELETE "))
  ).toHaveLength(2);
  expect(
    result.requests.filter((request) => request.startsWith("GET "))
  ).toHaveLength(1);
});

test("a clean-up stops after the attempt limit when dropped DELETEs never apply", async () => {
  const result = await cancelWithDeleteDrops({
    appliedOnDrop: false,
    dropDeletes: 100,
  });

  expect(result.succeeded).toBe(false);
  expect(
    result.requests.filter((request) => request.startsWith("DELETE "))
  ).toHaveLength(4);
  expect(
    result.requests.filter((request) => request.startsWith("GET "))
  ).toHaveLength(4);
});

test("a clean-up doesn't repeat a cancellation when the status check cannot confirm it", async () => {
  const result = await cancelWithDeleteDrops({
    appliedOnDrop: false,
    dropDeletes: 1,
    dropStatusReads: true,
  });

  expect(result.succeeded).toBe(false);
  expect(
    result.requests.filter((request) => request.startsWith("DELETE "))
  ).toHaveLength(1);
});
