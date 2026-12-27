import "@/shared/testing/workspace-test-env";

import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import {
  PreviewRuntimeBinding,
  previewBackendBranchTag,
  previewDatabaseEndpoint,
  previewRuntimeGeneration,
  previewServiceOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { CheckoutStatusUnavailable } from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";

const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
const selectCheckoutBackend = previewModule.checkoutBackend;
const remote = {
  VERCEL_ENV: "production",
  WORKSPACE_CHECKOUT_TRANSPORT: "rpc",
};
let backendSettings: Record<string, string | undefined> = remote;
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  checkoutBackend: Effect.suspend(() =>
    Effect.provideService(
      selectCheckoutBackend,
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown(backendSettings)
    )
  ),
}));

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type RpcCall = {
  readonly caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0];
  readonly preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1];
  readonly payload: unknown;
};
type PaymentReturnDestinationResult = ReturnType<
  RpcClient["paymentReturnDestination"]
>;
const rpcCalls: RpcCall[] = [];
let rpcResult: PaymentReturnDestinationResult = Effect.die(
  "Unexpected RPC call in payment return test."
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: (
    caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (
      client: Pick<RpcClient, "paymentReturnDestination">
    ) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      paymentReturnDestination: (payload) => {
        rpcCalls.push({ caller, preview, payload });
        return rpcResult;
      },
    }),
}));

const { checkoutPaymentReturnGet } = await import(
  "./checkout-payment-return-route.server"
);
const originalDatabase = WorkspaceDatabase.Default;
const originalReservations = WorkspaceReservationRepository.Live;
const unexpectedLocalBuild = mock(() =>
  Effect.die("Remote payment return tried to open a local service.")
);

beforeEach(() => {
  backendSettings = remote;
  rpcCalls.length = 0;
  rpcResult = Effect.die("Unexpected RPC call in payment return test.");
  unexpectedLocalBuild.mockClear();
  WorkspaceDatabase.Default = Layer.effect(
    WorkspaceDatabase,
    Effect.suspend(unexpectedLocalBuild)
  );
  WorkspaceReservationRepository.Live = Layer.effect(
    WorkspaceReservationRepository,
    Effect.suspend(unexpectedLocalBuild)
  );
});
afterEach(() => {
  WorkspaceDatabase.Default = originalDatabase;
  WorkspaceReservationRepository.Live = originalReservations;
  expect(unexpectedLocalBuild).not.toHaveBeenCalled();
});

const syntheticPreviewSettings = () => {
  const commitSha = "a".repeat(40);
  const deploymentId = "dpl_synthetic";
  const branch = "feature/payment-return";
  const databaseUrl =
    "postgresql://synthetic:synthetic@ep-preview-pooler.eu-central-1.aws.neon.tech/workspace";
  const branchTag = previewBackendBranchTag(branch);
  const binding = PreviewRuntimeBinding.make({
    commitSha,
    deploymentId,
    branchTag,
    databaseEndpoint: previewDatabaseEndpoint(databaseUrl) ?? "",
  });
  return {
    env: {
      VERCEL_ENV: "preview",
      WORKSPACE_DEPLOYMENT_STAGE: "preview",
      WORKSPACE_RUNTIME_HOST: "vercel",
      WORKSPACE_API_ORIGIN: previewServiceOrigin("api"),
      VERCEL_GIT_COMMIT_SHA: commitSha,
      VERCEL_DEPLOYMENT_ID: deploymentId,
      VERCEL_GIT_COMMIT_REF: branch,
      DATABASE_URL: databaseUrl,
    },
    expectedPreview: {
      commitSha,
      branchTag,
      generation: previewRuntimeGeneration(binding),
    },
  };
};

const invoke = async (
  search: string,
  {
    origin = "https://deskohub.test",
    locale = "en-US",
    orderId = "order-id",
    signal,
  }: {
    readonly origin?: string;
    readonly locale?: string;
    readonly orderId?: string;
    readonly signal?: AbortSignal;
  } = {}
) => {
  const request = new Request(
    `${origin}/${locale}/checkout/pay/return/${orderId}${search}`,
    {
      headers: { cookie: "synthetic-session=1" },
      ...(signal && { signal }),
    }
  );
  const response = await checkoutPaymentReturnGet(request, {
    params: Promise.resolve({ locale, orderId }),
  });
  expect(response.status).toBe(307);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.has("set-cookie")).toBe(false);
  return response.headers.get("location");
};

test("redirects a pass purchase using the public RPC caller and a single return hint", async () => {
  const orderId = crypto.randomUUID();
  const destination = `deskohub://passes/purchases/${orderId}?after=payment`;
  rpcResult = Effect.succeed({ destination });
  expect(
    await invoke("?outcome=success&passReturnTarget=native-app", { orderId })
  ).toBe(destination);
  expect(rpcCalls).toHaveLength(1);
  expect(rpcCalls[0]?.caller.locale).toBe("en-US");
  expect(rpcCalls[0]?.caller).not.toHaveProperty("cookie");
  expect(rpcCalls[0]?.preview).toBeUndefined();
  expect(rpcCalls[0]?.payload).toEqual({
    orderId,
    passReturnTarget: "native-app",
  });
});

test.each([
  "?passReturnTarget=web-app&passReturnTarget=native-app",
  "?passReturnTarget=bad",
])("ignores invalid pass hints on a web app return %s", async (search) => {
  const destination =
    "https://deskohub.test/app/reservations/order-id?after=payment";
  rpcResult = Effect.succeed({ destination });
  expect(await invoke(search)).toBe(destination);
  expect(rpcCalls.map(({ payload }) => payload)).toEqual([
    { orderId: "order-id" },
  ]);
});

test("finishes a preview lookup on its own binding even after disconnect", async () => {
  const preview = syntheticPreviewSettings();
  backendSettings = preview.env;
  const origin = "https://preview.deskohub.test";
  const destination = `${origin}/app/reservations/order-id?after=payment`;
  rpcResult = Effect.succeed({ destination });
  expect(
    await invoke("?outcome=success", {
      origin,
      locale: "cs-CZ",
      signal: AbortSignal.abort(),
    })
  ).toBe(destination);
  expect(rpcCalls).toHaveLength(1);
  expect(rpcCalls[0]?.caller.locale).toBe("cs-CZ");
  expect(rpcCalls[0]?.caller).not.toHaveProperty("cookie");
  expect(rpcCalls[0]?.preview).toEqual(preview.expectedPreview);
  expect(rpcCalls[0]?.payload).toEqual({ orderId: "order-id" });
});

const websiteStatus =
  "https://deskohub.test/en-US/reservation/status/order-id?outcome=cancelled";

test("returns to the site status page when the backend destination is absent or unavailable", async () => {
  for (const result of [
    Effect.succeed({}),
    Effect.fail(new CheckoutStatusUnavailable()),
  ]) {
    rpcResult = result;
    expect(await invoke("?outcome=cancelled")).toBe(websiteStatus);
  }
  expect(rpcCalls.map(({ payload }) => payload)).toEqual([
    { orderId: "order-id" },
    { orderId: "order-id" },
  ]);
});

test("an unclassified preview falls back to the site before RPC or any local lookup", async () => {
  backendSettings = { ...remote, VERCEL_ENV: "preview" };
  expect(await invoke("?outcome=cancelled")).toBe(websiteStatus);
  expect(rpcCalls).toEqual([]);
});

test("rejects invalid route parameters before building local services or calling RPC", async () => {
  backendSettings = {};
  const response = await checkoutPaymentReturnGet(
    new Request("https://deskohub.test/fr-FR/checkout/pay/return/order-id"),
    { params: Promise.resolve({ locale: "fr-FR", orderId: "order-id" }) }
  );
  expect(response.status).toBe(404);
  expect(rpcCalls).toEqual([]);
});
