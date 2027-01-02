import "@/shared/testing/workspace-test-env";

import { afterAll, expect, mock, test } from "bun:test";
import type { AnonymousCaller } from "@deskohub/workspace-rpc";
import type {
  MobileManifestRequest,
  MobilePublishRequest,
} from "@deskohub/workspace-rpc/mobile";
import { Effect } from "effect";

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
const mobileManifest = mock((_payload: typeof MobileManifestRequest.Type) =>
  Effect.succeed({
    body: "--sample\r\n",
    headers: [["content-type", "multipart/mixed; boundary=sample"]] as const,
  })
);
const publishMobileUpdate = mock((_payload: typeof MobilePublishRequest.Type) =>
  Effect.succeed({ result: "published", invalidated: [] } as const)
);
const client = { mobileManifest, publishMobileUpdate };
const remote = mock(
  (
    _caller: AnonymousCaller,
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    use: (rpc: typeof client) => unknown
  ) => use(client)
);

mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));

const { GET } = await import("./manifest/route");
const { POST } = await import("./route");
const previousTransport = process.env.WORKSPACE_MOBILE_TRANSPORT;
const previousVercelEnv = process.env.VERCEL_ENV;
Object.assign(process.env, {
  WORKSPACE_MOBILE_TRANSPORT: "rpc",
  VERCEL_ENV: "production",
});

afterAll(() => {
  if (previousTransport === undefined)
    delete process.env.WORKSPACE_MOBILE_TRANSPORT;
  else process.env.WORKSPACE_MOBILE_TRANSPORT = previousTransport;
  if (previousVercelEnv === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = previousVercelEnv;
});

test("forwards Expo headers and query fallbacks without cookies or credentials", async () => {
  const expoHeaders = {
    accept: "multipart/mixed",
    "expo-protocol-version": "1",
    "expo-platform": "android",
    "expo-runtime-version": "sample",
    "expo-current-update-id": "synthetic-update",
    "expo-expect-signature": "",
  };
  const response = await GET(
    new Request(
      "https://workspace.example.test/api/mobile/updates/manifest?platform=android&runtime-version=sample",
      {
        headers: {
          ...expoHeaders,
          cookie: "synthetic-session=1",
          authorization: "Bearer synthetic",
          "expo-unrecognized": "omit",
        },
      }
    )
  );

  expect(remote.mock.calls.at(-1)?.[0]).not.toHaveProperty("cookie");
  expect(mobileManifest).toHaveBeenCalledWith({
    headers: expoHeaders,
    platform: "android",
    runtimeVersion: "sample",
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe(
    "multipart/mixed; boundary=sample"
  );
  expect(await response.text()).toBe("--sample\r\n");
});

test("passes the publisher bearer in the payload and unwraps the mutation result", async () => {
  const authorization = "Bearer synthetic";
  const body = '{"type":"rollBackToEmbedded"}';
  const response = await POST(
    new Request("https://workspace.example.test/api/mobile/updates", {
      method: "POST",
      body,
      headers: { authorization, cookie: "synthetic-session=1" },
    })
  );

  expect(remote.mock.calls.at(-1)?.[0]).not.toHaveProperty("cookie");
  expect(publishMobileUpdate).toHaveBeenCalledWith({ authorization, body });
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({ status: "published" });
});
