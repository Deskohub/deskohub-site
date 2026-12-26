import { expect, test } from "bun:test";
import { layerCallerContextClient } from "@deskohub/workspace-rpc";
import { MobileRpcs } from "@deskohub/workspace-rpc/mobile";
import { ConfigProvider, Effect, Layer, Option, Result } from "effect";
import { RpcTest } from "effect/rpc";
import {
  capturedCloudLog,
  expectFailureLogged,
} from "../../shared/testing/cloud-log-fixtures";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { MobileRpcHandlersOver } from "./mobile-rpc-handlers";
import { MobileUpdatePublications } from "./mobile-update-publications.service";

const makeClient = () => RpcTest.makeClient(MobileRpcs, { flatten: true });
type MobileClient = Effect.Success<ReturnType<typeof makeClient>>;

const call = async <A, E>(
  env: Record<string, string>,
  use: (client: MobileClient) => Effect.Effect<A, E>
) => {
  const { lines, layer: log } = capturedCloudLog();
  const handlers = MobileRpcHandlersOver.pipe(
    Layer.provide(
      Layer.mergeAll(
        // No publication exists yet, as on a fresh deployment.
        Layer.mock(MobileUpdatePublications)({
          latest: () => Effect.succeedNone,
        }),
        ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
        log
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
  return { result, lines };
};

test("logs why a manifest cannot be signed before rejecting it", async () => {
  const { result, lines } = await call({}, (client) =>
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
  expectFailureLogged(lines, {
    rpc: "Mobile.manifest",
    answer: "MobileUpdateRejected",
    causes: [
      "mobile_updates_signing_unavailable",
      "ManifestSigningUnavailable",
    ],
  });
});

test("logs an unconfigured publish token", async () => {
  const { result, lines } = await call({}, (client) =>
    client("Mobile.publish", { authorization: "Bearer guess", body: "{}" })
  );

  expect(Result.isFailure(result) && result.failure).toMatchObject({
    statusCode: 503,
    code: "mobile_updates_publishing_unconfigured",
  });
  expectFailureLogged(lines, {
    rpc: "Mobile.publish",
    answer: "MobileUpdateRejected",
    causes: ["mobile_updates_publishing_unconfigured"],
  });
});

test("does not log a rejected publisher", async () => {
  const token = "synthetic-publish-token-".padEnd(40, "x");
  const { result, lines } = await call(
    { MOBILE_UPDATES_PUBLISH_TOKEN: token },
    (client) =>
      client("Mobile.publish", { authorization: "Bearer guess", body: "{}" })
  );

  expect(Result.isFailure(result) && result.failure).toMatchObject({
    statusCode: 401,
  });
  expect(lines).toEqual([]);
});
