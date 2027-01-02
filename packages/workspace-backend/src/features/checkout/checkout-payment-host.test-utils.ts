import { afterEach, beforeEach, expect, spyOn } from "bun:test";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import type { WorkspaceDatabase } from "../../db/database.service";
import { containerWebHandlerHost } from "../../shared/container-web-handler";
import {
  PreviewExternalProviders,
  previewExternalProviders,
} from "../../shared/preview-external-providers";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "../../shared/preview-runtime.test-utils";
import { toWebHandler } from "../../shared/web-handler";

export const disabledCheckoutPaymentFailure = {
  _tag: "ConfigError",
  cause: {
    _tag: "SourceError",
    message:
      'Preview external provider "checkoutPayment" is disabled for this runtime.',
  },
};

export const withNexiCredentials = (settings: Settings): Settings => ({
  ...settings,
  NEXI_API_ORIGIN: "https://nexi.invalid",
  NEXI_API_KEY: "synthetic-nexi-key",
});

export function forbidCheckoutNetwork() {
  let globalFetch: ReturnType<typeof spyOn>;
  beforeEach(() => {
    globalFetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        () => Promise.reject(new Error("the global fetch must stay unused")),
        { preconnect: globalThis.fetch.preconnect }
      )
    );
  });
  afterEach(() => {
    try {
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      globalFetch.mockRestore();
    }
  });
}

export function refusedCheckoutProviders() {
  const apiRuntime = runtimeFor(1878, "api");
  const workerRuntime = runtimeFor(1878, "tasks-worker");
  const redeployed = runtimeFor(1878, "api");
  redeployed.input.expected.deploymentId = "dpl_Redeployed1878";
  redeployed.input.env.WORKSPACE_PREVIEW_DEPLOYMENT_ID = "dpl_Redeployed1878";

  const api = runtimeSettingsFor(apiRuntime);
  const apiBinding = bindingFor(apiRuntime);
  const worker = runtimeSettingsFor(workerRuntime);
  const workerBinding = bindingFor(workerRuntime);
  const sibling = runtimeSettingsFor(runtimeFor(18780));
  const enabled = previewExternalProviders({
    binding: apiBinding,
    role: "api",
    checkoutPayment: "mock",
  });

  const refusedCases: readonly {
    readonly settings: Settings;
    readonly providers: Layer.Layer<PreviewExternalProviders>;
  }[] = [
    {
      settings: api,
      providers: previewExternalProviders({ binding: apiBinding, role: "api" }),
    },
    {
      settings: worker,
      providers: previewExternalProviders({
        binding: workerBinding,
        role: "tasks-worker",
      }),
    },
    {
      settings: worker,
      providers: previewExternalProviders({
        binding: workerBinding,
        role: "tasks-worker",
        checkoutPayment: "mock",
      }),
    },
    ...[
      sibling,
      worker,
      runtimeSettingsFor(redeployed),
      { ...api, DATABASE_URL: sibling.DATABASE_URL },
      { ...api, WORKSPACE_DEPLOYMENT_STAGE: "production" },
    ].map((settings) => ({ settings, providers: enabled })),
    {
      settings: api,
      providers: previewExternalProviders(undefined),
    },
    {
      settings: api,
      providers: Reflect.apply(previewExternalProviders, undefined, [
        {
          binding: apiBinding,
          role: "api",
          checkoutPayment: "nexi",
        },
      ]),
    },
    {
      settings: api,
      providers: Reflect.apply(Layer.succeed, undefined, [
        PreviewExternalProviders,
        {},
      ]),
    },
  ];
  return refusedCases;
}

// Exercise checkout preparation and payment lookup through independent HTTP
// handlers. Each host owns its own memoized services and database.
export async function checkoutHostResponse(
  settings: Settings,
  providers: Layer.Layer<PreviewExternalProviders> | undefined,
  database: Layer.Layer<WorkspaceDatabase>,
  query: Effect.Effect<unknown, { readonly message: string }, WorkspaceDatabase>
) {
  const host = await Effect.runPromise(
    containerWebHandlerHost.pipe(
      Effect.provide(
        Layer.merge(providers ?? Layer.empty, configured(settings))
      )
    )
  );
  const handler = toWebHandler(
    HttpRouter.add(
      "GET",
      "/",
      query.pipe(
        Effect.provide(database),
        Effect.result,
        Effect.map((result) =>
          HttpServerResponse.jsonUnsafe(
            result._tag === "Success"
              ? result.success
              : { ok: false, message: result.failure.message }
          )
        )
      )
    ),
    { ...host, memoMap: Layer.makeMemoMapUnsafe() }
  );
  const response = await handler(
    new Request("https://workspace.example.test/")
  );
  return response.json();
}
