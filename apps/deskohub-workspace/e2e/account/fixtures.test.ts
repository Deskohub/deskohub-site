import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { Effect, Exit, Schema } from "effect";
import { withInstantSleepsAroundFetch } from "@/shared/testing/workspace-test-clock.test-utils";
import type { DatasourceConfig } from "../config";
import { makeLocalDotyposConfig } from "../integrations/dotypos.test-utils";
import {
  expireSyntheticCustomerProfile,
  setSyntheticCustomerProfileTags,
} from "./fixtures";

const customerPatchSchema = Schema.Struct({
  expireDate: Schema.optionalKey(Schema.NullOr(Schema.String)),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
});
const decodeCustomerPatch = Schema.decodeUnknownSync(
  Schema.fromJsonString(customerPatchSchema)
);

const patchCustomerAgainst = async (input: {
  readonly appliedOnDrop: boolean;
  readonly conflictOnFirstPatch?: boolean;
  readonly dropPatches: number;
  readonly dropSettleReads?: number;
  readonly initialTags?: readonly string[];
  readonly run: (
    config: DatasourceConfig,
    customerId: typeof DotyposCustomerIdSchema.Type
  ) => Effect.Effect<void, unknown>;
}) => {
  const customerId = DotyposCustomerIdSchema.make("777000111");
  const requests: string[] = [];
  let etag = '"v1"';
  let version = 1;
  let expireDate: string | null = null;
  let tags: readonly string[] = input.initialTags ?? ["campaign-tag"];
  let remainingPatchDrops = input.dropPatches;
  let remainingSettleReadDrops = input.dropSettleReads ?? 0;
  let patchCount = 0;

  const customerBody = () =>
    JSON.stringify({
      id: customerId,
      _cloudId: "cloud-id",
      firstName: "Synthetic",
      lastName: "E2E",
      expireDate,
      tags,
      points: "0",
      flags: "0",
      display: true,
      deleted: false,
    });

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

    if (
      request.method === "GET" &&
      path === `/clouds/cloud-id/customers/${customerId}`
    ) {
      if (patchCount > 0 && remainingSettleReadDrops > 0) {
        remainingSettleReadDrops -= 1;
        request.socket.destroy();
        return;
      }
      response.writeHead(200, {
        connection: "close",
        "content-type": "application/json",
        etag,
      });
      response.end(customerBody());
      return;
    }

    if (
      request.method === "PATCH" &&
      path === `/clouds/cloud-id/customers/${customerId}`
    ) {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        patchCount += 1;
        if (input.conflictOnFirstPatch && patchCount === 1) {
          response.writeHead(412, {
            connection: "close",
            "content-type": "application/json",
          });
          response.end("{}");
          return;
        }
        const ifMatch = request.headers["if-match"];
        if (ifMatch !== etag) {
          response.writeHead(412, {
            connection: "close",
            "content-type": "application/json",
          });
          response.end("{}");
          return;
        }
        const parsed = decodeCustomerPatch(
          Buffer.concat(chunks).toString("utf8")
        );
        const applyPatch = () => {
          if (parsed.expireDate !== undefined) expireDate = parsed.expireDate;
          if (parsed.tags !== undefined) tags = parsed.tags;
          version += 1;
          etag = `"v${version}"`;
        };
        if (remainingPatchDrops > 0) {
          remainingPatchDrops -= 1;
          if (input.appliedOnDrop) applyPatch();
          request.socket.destroy();
          return;
        }
        applyPatch();
        response.writeHead(200, {
          connection: "close",
          "content-type": "application/json",
          etag,
        });
        response.end(customerBody());
      });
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
      input
        .run(makeLocalDotyposConfig(address.port), customerId)
        .pipe(withInstantSleepsAroundFetch)
    );
    return {
      expireDate,
      requests,
      succeeded: Exit.isSuccess(exit),
      tags,
    };
  } finally {
    server.closeAllConnections();
    server.close();
  }
};

test("expireSyntheticCustomerProfile settles a dropped PATCH that already expired the profile", async () => {
  const result = await patchCustomerAgainst({
    appliedOnDrop: true,
    dropPatches: 1,
    run: (config, customerId) =>
      expireSyntheticCustomerProfile(config, customerId, { clearTags: true }),
  });

  expect(result.succeeded).toBe(true);
  expect(result.expireDate).not.toBeNull();
  expect(result.tags).toEqual([]);
  // 1 dropped PATCH + 1 inner replay that hits 412; settled via GET with no second outer PATCH.
  expect(
    result.requests.filter((request) => request.startsWith("PATCH "))
  ).toHaveLength(2);
  expect(
    result.requests.filter((request) => request.startsWith("GET "))
  ).toHaveLength(2);
});

test("expireSyntheticCustomerProfile retries after dropped PATCHes that did not apply", async () => {
  // DotyposService replays customer.patch up to 3 times (4 requests) inside one
  // call; dropping 4 PATCHes forces the first outer attempt to surface
  // DotyposUncertain before the outer helper checks state and retries.
  const result = await patchCustomerAgainst({
    appliedOnDrop: false,
    dropPatches: 4,
    run: (config, customerId) =>
      expireSyntheticCustomerProfile(config, customerId),
  });

  expect(result.succeeded).toBe(true);
  expect(result.expireDate).not.toBeNull();
});

test("setSyntheticCustomerProfileTags settles a dropped PATCH that already cleared the tags", async () => {
  const result = await patchCustomerAgainst({
    appliedOnDrop: true,
    dropPatches: 1,
    run: (config, customerId) =>
      setSyntheticCustomerProfileTags(config, customerId, []),
  });

  expect(result.succeeded).toBe(true);
  expect(result.tags).toEqual([]);
  expect(
    result.requests.filter((request) => request.startsWith("PATCH "))
  ).toHaveLength(2);
  expect(
    result.requests.filter((request) => request.startsWith("GET "))
  ).toHaveLength(2);
});

test("setSyntheticCustomerProfileTags fails once the retry limit is exhausted", async () => {
  const result = await patchCustomerAgainst({
    appliedOnDrop: false,
    dropPatches: 100,
    run: (config, customerId) =>
      setSyntheticCustomerProfileTags(config, customerId, []),
  });

  expect(result.succeeded).toBe(false);
  expect(result.tags).toEqual(["campaign-tag"]);
  // 4 outer attempts (initial + 3 retries), each doing 1 ETag GET + 1 settle GET.
  expect(
    result.requests.filter((request) => request.startsWith("GET "))
  ).toHaveLength(8);
});

test("expireSyntheticCustomerProfile stops without repeating an outer PATCH when the settling read fails", async () => {
  // DotyposService retries getCustomer up to 3 times (4 GETs). Drop only those
  // 4 settling GETs so a broken outer retry would read the fresh ETag and issue
  // a third PATCH instead of stopping on the unreadable status check.
  const result = await patchCustomerAgainst({
    appliedOnDrop: true,
    dropPatches: 1,
    dropSettleReads: 4,
    run: (config, customerId) =>
      expireSyntheticCustomerProfile(config, customerId),
  });

  expect(result.succeeded).toBe(false);
  expect(
    result.requests.filter((request) => request.startsWith("PATCH "))
  ).toHaveLength(2);
  // 1 initial ETag GET + 4 dropped settling GETs; no retry ETag GET.
  expect(
    result.requests.filter((request) => request.startsWith("GET "))
  ).toHaveLength(5);
});

test("setSyntheticCustomerProfileTags stops immediately on a plain version conflict", async () => {
  const result = await patchCustomerAgainst({
    appliedOnDrop: false,
    conflictOnFirstPatch: true,
    dropPatches: 0,
    run: (config, customerId) =>
      setSyntheticCustomerProfileTags(config, customerId, []),
  });

  expect(result.succeeded).toBe(false);
  expect(
    result.requests.filter((request) => request.startsWith("PATCH "))
  ).toHaveLength(1);
  expect(
    result.requests.filter((request) => request.startsWith("GET "))
  ).toHaveLength(1);
});
