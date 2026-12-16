import "@/shared/testing/workspace-test-env";
import { expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { testEmailAddress } from "@deskohub/test-email";
import { WorkspaceBackendLive } from "@deskohub/workspace-backend";
import { ContainerAuthGateway } from "@deskohub/workspace-backend/features/account/auth/container-auth";
import { magicLinkDevelopmentLogCode } from "@deskohub/workspace-backend/features/account/auth/magic-link-policy";
import { authGatewayScreeningHeader } from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Exit, Option, Schema } from "effect";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";

const database = await connectWorkspacePostgresTestDatabase();
const localOrigin = "http://localhost:3000";

const authConfig = (
  stage: string,
  origin: string,
  nodeEnv = "development",
  vercelEnv = stage,
  extra: Readonly<Record<string, string>> = {}
) =>
  ConfigProvider.fromEnvRecord({
    DATABASE_URL: requireTestDatabase(database).pool.options.connectionString,
    BETTER_AUTH_SECRETS: `1:${randomBytes(32).toString("base64url")}`,
    WORKSPACE_DEPLOYMENT_STAGE: stage,
    WORKSPACE_PUBLIC_ORIGIN: origin,
    VERCEL_ENV: vercelEnv,
    NODE_ENV: nodeEnv,
    ...extra,
  });

const session = (
  stage: string,
  origin: string,
  nodeEnv = "development",
  vercelEnv = stage
) =>
  Effect.gen(function* () {
    const gateway = yield* ContainerAuthGateway;
    if (!gateway) return 503;
    const response = yield* Effect.promise(() =>
      gateway.handler(
        new Request(`${origin}/api/auth/get-session`, {
          headers: { host: new URL(origin).host },
        })
      )
    );
    return response.status;
  }).pipe(
    Effect.provide(WorkspaceBackendLive),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      authConfig(stage, origin, nodeEnv, vercelEnv)
    ),
    Effect.runPromiseExit
  );

test.skipIf(!database)(
  "the development auth gateway serves anonymous session reads",
  async () => {
    const result = await session("development", localOrigin);
    expect(Exit.isSuccess(result) && result.value).toBe(200);
  }
);

test.skipIf(!database).each([
  ["development", "http://localhost:3001"],
  ["development", "https://external.example"],
  ["preview", localOrigin],
  ["production", localOrigin],
])("rejects a mismatched %s auth origin %s", async (stage, origin) => {
  expect(Exit.isFailure(await session(stage, origin))).toBe(true);
});

test.skipIf(!database).each([
  ["production", "development"],
  ["development", "preview"],
  ["development", "production"],
])(
  "local auth rejects NODE_ENV=%s and VERCEL_ENV=%s",
  async (nodeEnv, vercelEnv) => {
    const result = await session(
      "development",
      localOrigin,
      nodeEnv,
      vercelEnv
    );
    expect(Exit.isFailure(result)).toBe(true);
  }
);

test.skipIf(!database)(
  "a local Console delivery completes sign-in",
  async () => {
    const email = testEmailAddress(`local-${crypto.randomUUID()}`);
    const readDelivery = Schema.decodeUnknownOption(
      Schema.fromJsonString(
        Schema.Struct({
          code: Schema.Literal(magicLinkDevelopmentLogCode),
          recipient: Schema.Literal(email),
          url: Schema.String,
        })
      )
    );
    let link: string | undefined;
    const capture = spyOn(console, "log").mockImplementation((line) => {
      const delivery = readDelivery(line);
      if (Option.isSome(delivery)) link = delivery.value.url;
    });
    try {
      const signedIn = await Effect.gen(function* () {
        const gateway = yield* ContainerAuthGateway;
        if (!gateway) return false;
        const headers = {
          host: new URL(localOrigin).host,
          origin: localOrigin,
        };
        const sent = yield* Effect.promise(() =>
          gateway.handler(
            new Request(`${localOrigin}/api/auth/sign-in/magic-link`, {
              method: "POST",
              headers: {
                ...headers,
                "content-type": "application/json",
                [authGatewayScreeningHeader]: "pass",
              },
              body: JSON.stringify({ email }),
            })
          )
        );
        expect(sent.status).toBe(200);
        expect(Boolean(link)).toBe(true);
        if (!link || new URL(link).origin !== localOrigin) return false;
        const verify = new Request(link, { headers });
        const verified = yield* Effect.promise(() => gateway.handler(verify));
        const cookie = verified.headers
          .getSetCookie()
          .map((value) => value.split(";")[0])
          .join("; ");
        const response = yield* Effect.promise(() =>
          gateway.handler(
            new Request(`${localOrigin}/api/auth/get-session`, {
              headers: { ...headers, cookie },
            })
          )
        );
        const data = yield* Effect.promise(() => response.json());
        return (
          response.ok &&
          Schema.is(
            Schema.Struct({
              user: Schema.Struct({ email: Schema.Literal(email) }),
            })
          )(data)
        );
      }).pipe(
        Effect.provide(WorkspaceBackendLive),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          authConfig("development", localOrigin)
        ),
        Effect.runPromise
      );
      expect(signedIn).toBe(true);
    } finally {
      capture.mockRestore();
    }
  }
);

/** The development gateway's Google sign-in status under the given settings. */
const googleSignInStatus = (google: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const gateway = yield* ContainerAuthGateway;
    if (!gateway) return undefined;
    const response = yield* Effect.promise(() =>
      gateway.handler(
        new Request(`${localOrigin}/api/auth/google/status`, {
          headers: { host: new URL(localOrigin).host },
        })
      )
    );
    return Schema.decodeUnknownSync(Schema.Struct({ enabled: Schema.Boolean }))(
      yield* Effect.promise(() => response.json())
    ).enabled;
  }).pipe(
    Effect.provide(WorkspaceBackendLive),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      authConfig(
        "development",
        localOrigin,
        "development",
        "development",
        google
      )
    ),
    Effect.runPromiseExit
  );

test.skipIf(!database)(
  "signs in with Google only when both OAuth client settings are present",
  async () => {
    const clientId = "synthetic-client.apps.googleusercontent.com";
    const clientSecret = `synthetic-${crypto.randomUUID()}`;

    expect(await googleSignInStatus({})).toEqual(Exit.succeed(false));
    expect(
      await googleSignInStatus({
        GOOGLE_CLIENT_ID: clientId,
        GOOGLE_CLIENT_SECRET: clientSecret,
      })
    ).toEqual(Exit.succeed(true));
    for (const partial of [
      { GOOGLE_CLIENT_ID: clientId },
      { GOOGLE_CLIENT_SECRET: clientSecret },
    ]) {
      const result = await googleSignInStatus(partial);
      expect(Exit.isFailure(result)).toBe(true);
      expect(String(result)).not.toContain(clientSecret);
    }
  }
);
