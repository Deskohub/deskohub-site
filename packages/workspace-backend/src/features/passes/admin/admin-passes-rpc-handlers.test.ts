import { expect, test } from "bun:test";
import { DotyposCustomerIdSchema, DotyposService } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  AdminPassesRpcs,
  AdminReservationPassLinksRequest,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import { WorkspaceDatabase } from "../../../db/database.service";
import { CallerContextLive } from "../../../workspace-rpc-handlers";
import {
  RequireAdministratorLive,
  WorkspaceSessionAuthority,
} from "../../account/auth/rpc-session";
import { AdministrationCustomerDirectory } from "../../administration/customer-directory.service";
import { AccountRoleGrants } from "../../administrators/backend/account-role-grants.service";
import { ReviewAccounts } from "../../review-accounts/backend/review-accounts.repository";
import { adminPassesRpcHandlersOver } from "./admin-passes-rpc-handlers";

const passId = orderIdSchema.make("00000000-0000-4000-8000-000000000001");
const customerId = DotyposCustomerIdSchema.make("customer-synthetic");
const reservationId = workspaceReservationIdSchema.make(
  "reservation-synthetic"
);

const makeClient = () => RpcTest.makeClient(AdminPassesRpcs, { flatten: true });

const run = (
  caller: "administrator" | "customer",
  call: (
    client: Effect.Success<ReturnType<typeof makeClient>>
  ) => Effect.Effect<unknown, unknown>
) => {
  // Any database read dies, as a broken connection would.
  const database = Layer.succeed(WorkspaceDatabase, {
    get db(): never {
      throw new Error("Synthetic database outage");
    },
    transaction: () => Effect.die(new Error("Synthetic database outage")),
  });
  const sources = Layer.merge(
    Layer.mock(AdministrationCustomerDirectory)({}),
    Layer.mock(DotyposService)({})
  );
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () => ({
      user: {
        id: customerAccountIdSchema.make("synthetic-actor"),
        email: testEmailAddress("passes-rpc-actor"),
        emailVerified: true,
        name: "Synthetic administrator",
        createdAt: new Date(0),
        updatedAt: new Date(0),
        deletionRequestedAt: null,
      },
    }),
  });
  const layer = Layer.mergeAll(
    adminPassesRpcHandlersOver(sources).pipe(Layer.provide(database)),
    RequireAdministratorLive.pipe(
      Layer.provide(
        Layer.mock(AccountRoleGrants)({
          has: () => Effect.succeed(caller === "administrator"),
        })
      )
    ),
    CallerContextLive.pipe(
      Layer.provide(
        Layer.merge(
          session,
          Layer.mock(ReviewAccounts)({
            isReviewAccount: () => Effect.succeed(false),
          })
        )
      )
    ),
    layerCallerContextClient({
      correlationId: crypto.randomUUID(),
      locale: "cs-CZ",
      clientAddress: Option.none(),
      userAgent: Option.none(),
      cookie: "__Secure-better-auth.session_token=synthetic-session",
    })
  );
  return Effect.runPromise(
    makeClient().pipe(
      Effect.flatMap((client) => Effect.result(call(client))),
      Effect.scoped,
      Effect.provide(layer)
    )
  ).then((result) => ({ result }));
};

test("reads no reservation links for no reservations", async () => {
  const { result } = await run("administrator", (client) =>
    client("AdminPasses.listReservationPassLinks", { reservationIds: [] })
  );
  expect(result).toEqual(Result.succeed([]));
});

test("reads storage failures as the passes being unavailable", async () => {
  for (const call of [
    (client: Effect.Success<ReturnType<typeof makeClient>>) =>
      client("AdminPasses.listPasses", { query: "synthetic" }),
    (client: Effect.Success<ReturnType<typeof makeClient>>) =>
      client("AdminPasses.getPass", { passId }),
    (client: Effect.Success<ReturnType<typeof makeClient>>) =>
      client("AdminPasses.listCustomerPasses", {
        customerId,
      }),
    (client: Effect.Success<ReturnType<typeof makeClient>>) =>
      client("AdminPasses.listReservationPassLinks", {
        reservationIds: [reservationId],
      }),
  ]) {
    const { result } = await run("administrator", call);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AdminPassesUnavailable" },
    });
  }
});

test("refuses a caller without an administrator grant", async () => {
  const { result } = await run("customer", (client) =>
    client("AdminPasses.getPass", { passId })
  );
  expect(Result.isFailure(result)).toBe(true);
});

test("bounds one batch of reservation links", () => {
  const batch = (length: number) =>
    Schema.decodeUnknownOption(AdminReservationPassLinksRequest)({
      reservationIds: Array.from({ length }, () => reservationId),
    });
  expect(Option.isSome(batch(500))).toBe(true);
  expect(Option.isNone(batch(501))).toBe(true);
});
