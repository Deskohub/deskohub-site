import { expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabase as WorkspaceDatabaseService,
} from "../../db/database.service";
import {
  WorkspaceDatabaseAdvisoryLock,
  type WorkspaceDatabaseAdvisoryLock as WorkspaceDatabaseAdvisoryLockService,
} from "../../db/postgres-advisory-lock";
import {
  ContainerAuthGateway,
  type ContainerAuthGateway as ContainerAuthGatewayService,
} from "../account/auth/container-auth";
import {
  ReviewAccounts,
  type ReviewAccounts as ReviewAccountsService,
} from "../review-accounts/backend/review-accounts.repository";
import { AdminApiGatewayContainer } from "./admin-api-container";
import { AdminApiGateway } from "./admin-api-gateway";

/** What the container's process provides; providers build per request. */
type Allowed =
  | ContainerAuthGatewayService
  | WorkspaceDatabaseService
  | WorkspaceDatabaseAdvisoryLockService
  | ReviewAccountsService;

const onlyAllowed: [Layer.Services<typeof AdminApiGatewayContainer>] extends [
  Allowed,
]
  ? true
  : false = true;

const processServices = Layer.mergeAll(
  // Building the gateway must not touch the database.
  Layer.succeed(WorkspaceDatabase, {
    get db(): never {
      throw new Error("The gateway read the database while booting");
    },
    transaction: () =>
      Effect.die(new Error("The gateway used the database while booting")),
  }),
  Layer.mock(WorkspaceDatabaseAdvisoryLock)({}),
  Layer.mock(ReviewAccounts)({})
);

const buildGateway = (auth: Layer.Layer<ContainerAuthGatewayService>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* AdminApiGateway;
    }).pipe(
      Effect.provide(
        AdminApiGatewayContainer.pipe(
          Layer.provide(Layer.merge(auth, processServices))
        )
      )
    )
  );

test("the admin API gateway needs only process services to build", () => {
  expect(onlyAllowed).toBe(true);
});

test("without a public origin the admin API surface stays unserved", async () => {
  expect(
    await buildGateway(Layer.succeed(ContainerAuthGateway, null))
  ).toBeNull();
});

test("builds a request handler without any provider configuration", async () => {
  const handler = await buildGateway(
    Layer.succeed(ContainerAuthGateway, {
      publicOrigin: "https://workspace.example.test",
      handler: async () => new Response(null, { status: 404 }),
      isTrustedOrigin: async () => false,
    })
  );
  expect(handler).toBeInstanceOf(Function);
});
