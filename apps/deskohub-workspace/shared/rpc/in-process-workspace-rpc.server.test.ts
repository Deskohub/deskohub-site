import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AccountRpcHandlers,
  CallerContextLive,
  RequireCustomerLive,
} from "@deskohub/workspace-backend";
import {
  privateRpcResponses,
  workspaceRpcOptions,
} from "@deskohub/workspace-backend/application-rpc-options";
import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import type { AuthoritySession } from "@deskohub/workspace-backend/features/account/auth/customer-account-session";
import { WorkspaceSessionAuthority } from "@deskohub/workspace-backend/features/account/auth/rpc-session";
import { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import {
  AccountRpcs,
  ContactRpcs,
  ContactSubmissionUnavailable,
  layerCallerContextClient,
  layerWorkspaceRpcProtocol,
  makeWorkspaceRpcClient,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import {
  Cause,
  ConfigProvider,
  type Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Redacted,
} from "effect";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { RpcServer } from "effect/rpc";

const sessionCookie = "__Secure-better-auth.session_token=synthetic-session";

let getSession: (headers: Headers) => Promise<AuthoritySession>;
let submit: Effect.Effect<void, ContactSubmissionUnavailable>;
const { handler, dispose } = HttpRouter.toWebHandler(
  RpcServer.layerHttp({
    ...workspaceRpcOptions,
    group: AccountRpcs.merge(ContactRpcs),
  }).pipe(
    Layer.provide(privateRpcResponses),
    Layer.provide(
      Layer.mergeAll(
        AccountRpcHandlers,
        ContactRpcs.toLayer(
          ContactRpcs.of({
            "Contact.submit": () => Effect.suspend(() => submit),
          })
        ),
        RequireCustomerLive,
        CallerContextLive,
        WorkspaceRpcSerialization
      )
    ),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(WorkspaceSessionAuthority, {
          getSession: ({ headers }) => getSession(headers),
        }),
        Layer.mock(ReviewAccounts, {
          isReviewAccount: () => Effect.succeed(false),
        }),
        Layer.mock(WorkspaceDatabase, {}),
        Layer.mock(WorkspaceDatabaseAdvisoryLock, {})
      )
    )
  ),
  { disableLogger: true }
);
afterAll(dispose);

const serve = (request: Request) => handler(request);
const start = mock(async (): Promise<typeof serve | undefined> => serve);
mock.module("@/shared/rpc/in-process-workspace-backend.server", () => ({
  startInProcessWorkspaceBackend: start,
}));
const { RequestCaller, WorkspaceRpcConnection, withWorkspaceRpcClient } =
  await import("./workspace-rpc-client.server");

type Client = Parameters<Parameters<typeof withWorkspaceRpcClient>[2]>[0];
type Connection = Context.Service.Shape<typeof WorkspaceRpcConnection>;

const ordinaryPreview = { VERCEL_ENV: "preview" };

const call = <A, E>(
  use: (client: Client) => Effect.Effect<A, E>,
  {
    environment = ordinaryPreview,
    cookie = sessionCookie,
  }: {
    readonly environment?: Record<string, string>;
    readonly cookie?: string;
  } = {}
) =>
  withWorkspaceRpcClient(
    RequestCaller.customer(new Headers({ cookie }), "en-US"),
    undefined,
    use,
    "protected-reservation"
  ).pipe(
    Effect.provide(
      ConfigProvider.layer(ConfigProvider.fromEnvRecord(environment))
    )
  );

/** The same handlers behind a real socket, as the Workspace API serves them. */
const overHttp = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: serve })
      ),
      (running) => Effect.promise(() => running.stop(true))
    );
    const connection: Connection = {
      use: (caller, _preview, use) =>
        makeWorkspaceRpcClient().pipe(
          Effect.flatMap(use),
          Effect.scoped,
          Effect.provide(
            Layer.merge(
              layerWorkspaceRpcProtocol({
                url: `http://127.0.0.1:${server.port}`,
                authorization: Effect.succeed(Redacted.make("synthetic")),
                invalidateAuthorization: () => Effect.void,
              }).pipe(Layer.provide(FetchHttpClient.layer)),
              layerCallerContextClient(caller)
            )
          )
        ),
    };
    return yield* effect.pipe(
      Effect.provideService(WorkspaceRpcConnection, connection)
    );
  }).pipe(Effect.scoped);

/** Runs `effect` over each transport and expects the same of both. */
const sameOnBoth = async <A, E>(effect: Effect.Effect<A, E>) => {
  const inProcess = await Effect.runPromiseExit(effect);
  expect(start).toHaveBeenCalled();
  start.mockClear();
  expect(await Effect.runPromiseExit(overHttp(effect))).toEqual(inProcess);
  expect(start).not.toHaveBeenCalled();
  return inProcess;
};

const signedIn = (client: Client) => client.accountIsSignedIn();
const send = (client: Client) =>
  client.submitContact({
    name: "Synthetic Visitor",
    email: testEmailAddress("in-process-rpc"),
    message: "Synthetic message",
  });

beforeEach(() => {
  start.mockClear();
  getSession = async () => null;
  submit = Effect.void;
});

describe("a call answers the same in this process and over HTTP", () => {
  test("with its result, for a caller who forwards only the session cookie", async () => {
    const forwarded: Array<[string, string][]> = [];
    getSession = async (headers) => {
      forwarded.push([...headers]);
      return {
        user: {
          id: "synthetic-account",
          name: "Synthetic Customer",
          email: testEmailAddress("in-process-rpc"),
          emailVerified: true,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        },
      };
    };
    expect(
      await sameOnBoth(
        call(signedIn, {
          cookie: `NEXT_LOCALE=cs-CZ; ${sessionCookie}; unrelated=dropped`,
        })
      )
    ).toEqual(Exit.succeed(true));
    expect(forwarded).toEqual([
      [["cookie", sessionCookie]],
      [["cookie", sessionCookie]],
    ]);
  });

  test("with a handler's typed error", async () => {
    submit = Effect.fail(new ContactSubmissionUnavailable());
    expect(await sameOnBoth(call(send))).toEqual(
      Exit.fail(new ContactSubmissionUnavailable())
    );
  });

  test("with the refusal of a signed-out caller", async () => {
    const refusal = await sameOnBoth(
      call((client) =>
        client.updateAccountProfile({
          phoneRegion: "CZ",
          profile: { firstName: "Synthetic" },
        })
      )
    );
    expect(refusal).toMatchObject(Exit.fail({ _tag: "CallerUnauthenticated" }));
  });

  test("with an unavailable backend for a defect, whose text never leaves it", async () => {
    submit = Effect.die(new Error("synthetic internal detail"));
    const exit = await sameOnBoth(call(send));
    expect(exit).toMatchObject(
      Exit.fail({ _tag: "BackendUnavailable", reason: "protocol" })
    );
    expect(JSON.stringify(exit)).not.toContain("synthetic internal detail");
  });

  test("with an interrupted handler when the caller gives up", async () => {
    const abandoned = Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      submit = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(stopped, undefined))
      );
      const caller = yield* Effect.forkChild(call(send));
      yield* Deferred.await(started);
      yield* Fiber.interrupt(caller);
      yield* Deferred.await(stopped).pipe(Effect.timeout("5 seconds"));
      const exit = yield* Fiber.await(caller);
      return Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
    });
    expect(await sameOnBoth(abandoned)).toEqual(Exit.succeed(true));
  });
});

describe("where a call without a preview binding goes", () => {
  const answered = (environment: Record<string, string>) =>
    Effect.runPromiseExit(call(signedIn, { environment }));

  test.each<Record<string, string>>([
    { VERCEL_ENV: "preview" },
    { VERCEL_ENV: "development" },
    { VERCEL_ENV: "preview", WORKSPACE_DEPLOYMENT_STAGE: "preview" },
    { VERCEL_ENV: "development", WORKSPACE_RUNTIME_HOST: "vercel" },
  ])("%o serves the backend itself", async (environment) => {
    expect(await answered(environment)).toEqual(Exit.succeed(false));
    expect(start).toHaveBeenCalledTimes(1);
  });

  test.each<Record<string, string>>([
    {},
    { VERCEL_ENV: "production" },
    { VERCEL_ENV: "production", WORKSPACE_DEPLOYMENT_STAGE: "preview" },
    { VERCEL_ENV: "preview", WORKSPACE_DEPLOYMENT_STAGE: "production" },
    { VERCEL_ENV: "sandbox" },
    { VERCEL_ENV: "preview", WORKSPACE_RUNTIME_HOST: "container" },
    { VERCEL_ENV: "preview", WORKSPACE_API_ORIGIN: " " },
    { VERCEL_ENV: "development", WORKSPACE_API_ORIGIN: "not an origin" },
    { VERCEL_ENV: "production", WORKSPACE_API_ORIGIN: "" },
  ])("%o is refused without loading a backend", async (environment) => {
    expect(await answered(environment)).toMatchObject(
      Exit.fail({ _tag: "BackendUnavailable", reason: "authorization" })
    );
    expect(start).not.toHaveBeenCalled();
  });

  test("a build that left the backend out refuses", async () => {
    start.mockResolvedValueOnce(undefined);
    expect(await answered(ordinaryPreview)).toMatchObject(
      Exit.fail({ _tag: "BackendUnavailable", reason: "authorization" })
    );
  });

  test("a backend that can't start is unavailable", async () => {
    start.mockRejectedValueOnce(new Error("synthetic startup failure"));
    expect(await answered(ordinaryPreview)).toMatchObject(
      Exit.fail({ _tag: "BackendUnavailable", reason: "protocol" })
    );
  });
});
