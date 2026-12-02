import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, test } from "bun:test";
import {
  AdminCustomerExportUnavailable,
  AdminReservationExportUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";

const access = mockAdministratorAccess();

let transport: "local" | "rpc" = "rpc";
const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  administrationBackend: Effect.sync(() => ({
    transport,
    preview: undefined,
  })),
}));

const requestContext = await import(
  "@/shared/backend/workspace-request-context"
);
mock.module("@/shared/backend/workspace-request-context", () => ({
  ...requestContext,
  currentRequestHeaders: Effect.succeed(new Headers()),
}));

const { CoworkPassesReleaseGate } = await import(
  "@/features/passes/backend/cowork-passes-release-gate"
);
const releaseGate = await import(
  "@/features/passes/backend/cowork-passes-release-gate"
);
mock.module("@/features/passes/backend/cowork-passes-release-gate", () => ({
  ...releaseGate,
  CoworkPassesReleaseGateForRun: CoworkPassesReleaseGate.fromDecision(true),
}));

const localCalls: unknown[] = [];
const { AdministrationService } = await import(
  "@/features/administration/administration.service"
);
AdministrationService.Live = Layer.mock(AdministrationService)({
  exportCustomers: (input) =>
    Effect.sync(() => {
      localCalls.push({ name: "exportCustomers", input });
      return [];
    }),
  exportReservations: (input) =>
    Effect.sync(() => {
      localCalls.push({ name: "exportReservations", input });
      return [];
    }),
});

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type ExportClient = Pick<
  RpcClient,
  "exportAdministrationCustomers" | "exportAdministrationReservations"
>;
const remoteCalls: unknown[] = [];
let remoteResult: Effect.Effect<unknown, unknown> = Effect.die("unset");
const answer =
  (name: string) =>
  <P>(payload: P) => {
    remoteCalls.push({ name, payload });
    return remoteResult;
  };
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: ExportClient) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      exportAdministrationCustomers: answer("exportAdministrationCustomers"),
      exportAdministrationReservations: answer(
        "exportAdministrationReservations"
      ),
    }),
}));

const customersRoute = await import("./customers/export/route");
const reservationsRoute = await import("./reservations/export/route");

const requestExport = (
  list: "customers" | "reservations",
  query: string,
  locale = "en-US"
) =>
  (list === "customers" ? customersRoute : reservationsRoute).GET(
    new Request(`https://deskohub.test/${locale}/admin/${list}/export${query}`),
    { params: Promise.resolve({ locale }) }
  );

beforeEach(() => {
  access.set("administrator");
  localCalls.length = 0;
  remoteCalls.length = 0;
});

describe("list exports over the Workspace backend", () => {
  beforeEach(() => {
    transport = "rpc";
  });

  test("exports customers remotely with the parsed list criteria", async () => {
    remoteResult = Effect.succeed([]);

    const response = await requestExport(
      "customers",
      "?marketingConsent=active"
    );

    expect(response.status).toBe(200);
    expect(remoteCalls).toMatchObject([
      {
        name: "exportAdministrationCustomers",
        payload: { marketingConsent: "active" },
      },
    ]);
    expect(localCalls).toEqual([]);
  });

  test("exports reservations remotely with released pass days", async () => {
    remoteResult = Effect.succeed([]);

    const response = await requestExport("reservations", "");

    expect(response.status).toBe(200);
    expect(remoteCalls).toMatchObject([
      {
        name: "exportAdministrationReservations",
        payload: { includePassDays: true },
      },
    ]);
    expect(localCalls).toEqual([]);
  });

  test("answers 503 with the stable code when the backend couldn't read Dotypos", async () => {
    for (const [list, failure] of [
      ["customers", new AdminCustomerExportUnavailable()],
      ["reservations", new AdminReservationExportUnavailable()],
    ] as const) {
      remoteResult = Effect.fail(failure);

      const response = await requestExport(list, "");

      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        code: "administration_list_source_unavailable",
      });
    }
  });

  test("never calls the backend for a non-administrator", async () => {
    access.set("not-administrator");

    const response = await requestExport("customers", "");

    expect(response.status).toBe(404);
    expect(remoteCalls).toEqual([]);
  });
});

describe("list exports in process", () => {
  beforeEach(() => {
    transport = "local";
  });

  test("exports both lists locally without calling the backend", async () => {
    expect((await requestExport("customers", "")).status).toBe(200);
    expect((await requestExport("reservations", "")).status).toBe(200);

    expect(localCalls).toMatchObject([
      { name: "exportCustomers", input: {} },
      { name: "exportReservations", input: { includePassDays: true } },
    ]);
    expect(remoteCalls).toEqual([]);
  });
});
