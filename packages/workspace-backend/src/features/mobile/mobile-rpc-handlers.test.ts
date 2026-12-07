import { expect, test } from "bun:test";
import { layerCallerContextClient } from "@deskohub/workspace-rpc";
import { MobileRpcs } from "@deskohub/workspace-rpc/mobile";
import { censorLoggerOptions } from "@deskohub/workspace-telemetry/censorship";
import { ConfigProvider, Effect, Layer, Logger, Option, Result } from "effect";
import { RpcTest } from "effect/rpc";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { MobileRpcHandlersOver } from "./mobile-rpc-handlers";
import { MobileUpdatePublications } from "./mobile-update-publications.service";

const makeClient = () => RpcTest.makeClient(MobileRpcs, { flatten: true });
type MobileClient = Effect.Success<ReturnType<typeof makeClient>>;

const call = async <A, E>(
  env: Record<string, string>,
  use: (client: MobileClient) => Effect.Effect<A, E>
) => {
  const errors: unknown[] = [];
  const handlers = MobileRpcHandlersOver.pipe(
    Layer.provide(
      Layer.mergeAll(
        // No publication exists yet, as on a fresh deployment.
        Layer.mock(MobileUpdatePublications)({
          latest: () => Effect.succeedNone,
        }),
        ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
        Logger.layer([
          Logger.make((options) => {
            if (options.logLevel === "Error") {
              errors.push(censorLoggerOptions(options).message);
            }
          }),
        ])
      )
    )
  );
  const result = await Effect.runPromise(
    makeClient().pipe(
      Effect.flatMap((client) => Effect.result(use(client))),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          handlers,
          CallerContextLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          })
        )
      )
    )
  );
  return { result, logged: JSON.stringify(errors) };
};

test("logs why a manifest cannot be signed before rejecting it", async () => {
  const { result, logged } = await call({}, (client) =>
    client("Mobile.manifest", {
      headers: {
        accept: "multipart/mixed",
        "expo-protocol-version": "1",
        "expo-expect-signature": 'sig, keyid="main", alg="rsa-v1_5-sha256"',
      },
      platform: "android",
      runtimeVersion: "1.0.0",
    })
  );

  expect(Result.isFailure(result) && result.failure).toMatchObject({
    _tag: "MobileUpdateRejected",
    statusCode: 503,
    code: "mobile_updates_signing_unavailable",
  });
  expect(logged).toContain("Mobile update request failed");
  expect(logged).toContain('"statusCode":503');
  expect(logged).toContain('"code":"mobile_updates_signing_unavailable"');
  expect(logged).toContain("ManifestSigningUnavailable");
});

test("logs an unconfigured publish token without a cause", async () => {
  const { result, logged } = await call({}, (client) =>
    client("Mobile.publish", { authorization: "Bearer guess", body: "{}" })
  );

  expect(Result.isFailure(result) && result.failure).toMatchObject({
    statusCode: 503,
    code: "mobile_updates_publishing_unconfigured",
  });
  expect(logged).toContain('"code":"mobile_updates_publishing_unconfigured"');
  expect(logged).not.toContain("cause");
});

test("does not log a rejected publisher", async () => {
  const token = "synthetic-publish-token-".padEnd(40, "x");
  const { result, logged } = await call(
    { MOBILE_UPDATES_PUBLISH_TOKEN: token },
    (client) =>
      client("Mobile.publish", { authorization: "Bearer guess", body: "{}" })
  );

  expect(Result.isFailure(result) && result.failure).toMatchObject({
    statusCode: 401,
  });
  expect(logged).toBe("[]");
});
