import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  DotyposBranchIdSchema,
  DotyposClientIdSchema,
  DotyposCloudIdSchema,
  DotyposCustomerIdSchema,
  DotyposEmployeeIdSchema,
} from "@deskohub/dotypos";
import { Effect, Exit, Schema } from "effect";
import { withInstantSleepsAroundFetch } from "@/shared/testing/workspace-test-clock.test-utils";
import type { DatasourceConfig } from "../config";
import { validE2ERuntimeEnvironment } from "../e2e-env.test-fixture";
import { workspaceE2ETimeouts } from "../timeouts";
import {
  expireSyntheticCustomerProfile,
  setSyntheticCustomerProfileTags,
} from "./fixtures";

const makeLocalDotyposConfig = (port: number | undefined): DatasourceConfig => {
  assert(port, "expected a local Dotypos server port");
  return {
    databaseUrl: "postgres://localhost/fake",
    databaseUrlUnpooled: "postgres://localhost/fake",
    dotypos: {
      apiTimeout: 1_000,
      apiUrl: `http://127.0.0.1:${port}`,
      branchId: DotyposBranchIdSchema.make("11111111"),
      clientId: DotyposClientIdSchema.make("e2e-client"),
      clientSecret: "e2e-client-secret",
      cloudId: DotyposCloudIdSchema.make("cloud-id"),
      employeeId: DotyposEmployeeIdSchema.make("22222222"),
      refreshToken: "e2e-refresh-token",
    },
    fixtureCapacityTarget: {
      baseUrl: validE2ERuntimeEnvironment.WORKSPACE_E2E_BASE_URL,
      githubRunAttempt: undefined,
      githubRunId: undefined,
      targetSha: undefined,
    },
    expectedCurrency: "CZK",
    nexiApiOrigin: "https://xpaysandbox.nexigroup.com",
    timeouts: workspaceE2ETimeouts,
  };
};

const customerPatchSchema = Schema.Struct({
  expireDate: Schema.optionalKey(Schema.NullOr(Schema.String)),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
});
const decodeCustomerPatch = Schema.decodeUnknownSync(
  Schema.fromJsonString(customerPatchSchema)
);

const patchCustomerAgainst = async (input: {
  readonly appliedOnDrop: boolean;
  readonly dropPatches: number;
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
