import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import { unusedWorkspaceDatabase } from "@deskohub/workspace-backend/db/recording-database.test-utils";
import { AdminPassesUnavailable } from "@deskohub/workspace-rpc";
import { Effect, Layer, Option } from "effect";
import { orderIdSchema } from "@/features/order";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { passDetailFixture } from "./installed-pass-attention.test-utils";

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

// Local reads run over services this test substitutes.
const { WorkspaceDatabase } = await import("@/db/database.service");
const originalDatabase = WorkspaceDatabase.Default;
WorkspaceDatabase.Default = unusedWorkspaceDatabase;
const { AdministrationCustomerDirectory } = await import(
  "@/features/administration/customer-directory.service"
);
const originalDirectory = AdministrationCustomerDirectory.Live;
AdministrationCustomerDirectory.Live = Layer.mock(
  AdministrationCustomerDirectory
)({});
const dotyposConfig = await import("@/shared/backend/config/dotypos.config");
mock.module("@/shared/backend/config/dotypos.config", () => ({
  ...dotyposConfig,
  WorkspaceDotyposLayer: Layer.empty,
}));

const localCalls: unknown[] = [];
const local =
  (name: string) =>
  <A>(answer: A) =>
  <I>(input: I) =>
    Effect.sync(() => {
      localCalls.push({ name, input });
      return answer;
    });
const page = {
  passes: [],
  total: 0,
  hasNextPage: false,
  searchIncomplete: false,
};
const passId = orderIdSchema.make("00000000-0000-4000-8000-000000000002");
const reservationId = workspaceReservationIdSchema.make(
  "reservation-synthetic"
);
const customerId = DotyposCustomerIdSchema.make("customer-synthetic");
const tableId = DotyposTableIdSchema.make("table-synthetic");
const passReads = await import("./pass-reads");
mock.module("./pass-reads", () => ({
  ...passReads,
  listAdminPasses: local("listAdminPasses")(page),
  readAdminCustomerPasses: local("readAdminCustomerPasses")({
    held: [],
    boughtForOthers: [],
    spent: [],
  }),
  readReservationPassLinks: local("readReservationPassLinks")(
    new Map([[reservationId, { product: "unlimited", passId }]])
  ),
}));
const detailView = await import(
  "@deskohub/workspace-backend/features/passes/admin/pass-detail-view"
);
mock.module(
  "@deskohub/workspace-backend/features/passes/admin/pass-detail-view",
  () => ({
    ...detailView,
    readAdminPassView: local("readAdminPassView")(Option.none()),
  })
);

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type PassesClient = Pick<
  RpcClient,
  | "listAdministrationPasses"
  | "getAdministrationPass"
  | "listAdministrationCustomerPasses"
  | "listAdministrationReservationPassLinks"
>;
const remoteCalls: unknown[] = [];
let replies: Partial<{
  [K in keyof PassesClient]: ReturnType<PassesClient[K]>;
}> = {};
const answer = <A, E>(
  name: keyof PassesClient,
  payload: Parameters<PassesClient[keyof PassesClient]>[0],
  reply: Effect.Effect<A, E> | undefined
) => {
  remoteCalls.push({ name, payload });
  return reply ?? Effect.die("unexpected pass request");
};
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: PassesClient) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      listAdministrationPasses: (payload) =>
        answer(
          "listAdministrationPasses",
          payload,
          replies.listAdministrationPasses
        ),
      getAdministrationPass: (payload) =>
        answer("getAdministrationPass", payload, replies.getAdministrationPass),
      listAdministrationCustomerPasses: (payload) =>
        answer(
          "listAdministrationCustomerPasses",
          payload,
          replies.listAdministrationCustomerPasses
        ),
      listAdministrationReservationPassLinks: (payload) =>
        answer(
          "listAdministrationReservationPassLinks",
          payload,
          replies.listAdministrationReservationPassLinks
        ),
    }),
}));

const requestContext = await import(
  "@/shared/backend/workspace-request-context"
);
mock.module("@/shared/backend/workspace-request-context", () => ({
  ...requestContext,
  currentRequestHeaders: Effect.succeed(new Headers()),
}));

const {
  listAdministrationPasses,
  readAdministrationCustomerPasses,
  readAdministrationPass,
  readAdministrationReservationPassLinks,
} = await import("./pass-reads-transport.server");

afterAll(() => {
  WorkspaceDatabase.Default = originalDatabase;
  AdministrationCustomerDirectory.Live = originalDirectory;
});

beforeEach(() => {
  localCalls.length = 0;
  remoteCalls.length = 0;
  replies = {};
});

describe("pass administration over the Workspace backend", () => {
  beforeEach(() => {
    transport = "rpc";
  });

  test("lists passes remotely with the administrator's filters", async () => {
    replies.listAdministrationPasses = Effect.succeed(page);
    const input = { product: "unlimited", page: 2 } as const;

    expect(
      await Effect.runPromise(listAdministrationPasses("cs-CZ", input))
    ).toEqual(page);
    expect(remoteCalls).toEqual([
      { name: "listAdministrationPasses", payload: input },
    ]);
    expect(localCalls).toEqual([]);
  });

  test("reads a found pass remotely and an absent one as none", async () => {
    const pass = {
      ...passDetailFixture,
      pass: { ...passDetailFixture.pass, id: passId },
      deskLabels: [{ tableId, label: "Desk 1" }],
      actions: { adjustment: null, audit: [] },
    };
    replies.getAdministrationPass = Effect.succeed({ kind: "found", pass });
    expect(
      await Effect.runPromise(readAdministrationPass("en-US", passId))
    ).toEqual(Option.some(pass));

    replies.getAdministrationPass = Effect.succeed({ kind: "absent" });
    expect(
      await Effect.runPromise(readAdministrationPass("en-US", passId))
    ).toEqual(Option.none());
    expect(remoteCalls).toEqual([
      { name: "getAdministrationPass", payload: { passId } },
      { name: "getAdministrationPass", payload: { passId } },
    ]);
  });

  test("keys remote reservation links by reservation", async () => {
    replies.listAdministrationReservationPassLinks = Effect.succeed([
      { reservationId, product: "entry-pack", passId },
    ]);

    expect(
      await Effect.runPromise(
        readAdministrationReservationPassLinks("en-US", [reservationId])
      )
    ).toEqual(new Map([[reservationId, { product: "entry-pack", passId }]]));
    expect(remoteCalls).toEqual([
      {
        name: "listAdministrationReservationPassLinks",
        payload: { reservationIds: [reservationId] },
      },
    ]);
  });

  test("passes a remote failure on as unavailable", async () => {
    replies.listAdministrationCustomerPasses = Effect.fail(
      new AdminPassesUnavailable()
    );

    const exit = await Effect.runPromiseExit(
      readAdministrationCustomerPasses("en-US", customerId)
    );
    expect(exit._tag).toBe("Failure");
    expect(remoteCalls).toEqual([
      { name: "listAdministrationCustomerPasses", payload: { customerId } },
    ]);
  });
});

describe("pass administration in process", () => {
  beforeEach(() => {
    transport = "local";
  });

  test("reads every pass view locally without calling the backend", async () => {
    expect(
      await Effect.runPromise(listAdministrationPasses("en-US", {}))
    ).toEqual(page);
    expect(
      await Effect.runPromise(readAdministrationPass("en-US", passId))
    ).toEqual(Option.none());
    expect(
      await Effect.runPromise(
        readAdministrationCustomerPasses("en-US", customerId)
      )
    ).toEqual({ held: [], boughtForOthers: [], spent: [] });
    expect(
      await Effect.runPromise(
        readAdministrationReservationPassLinks("en-US", [reservationId])
      )
    ).toEqual(new Map([[reservationId, { product: "unlimited", passId }]]));

    expect(localCalls).toEqual([
      { name: "listAdminPasses", input: {} },
      { name: "readAdminPassView", input: passId },
      { name: "readAdminCustomerPasses", input: customerId },
      { name: "readReservationPassLinks", input: [reservationId] },
    ]);
    expect(remoteCalls).toEqual([]);
  });
});
