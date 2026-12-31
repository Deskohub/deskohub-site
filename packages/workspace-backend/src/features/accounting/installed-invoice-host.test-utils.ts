import { expect } from "bun:test";
import { Effect, Layer } from "effect";
import {
  PreviewTaskPublication,
  previewTaskPublication,
} from "../../shared/backend/queue/preview-task-publication";
import {
  PreviewExternalProviders,
  previewExternalProviders,
} from "../../shared/preview-external-providers";
import { makePreviewHarness } from "../../shared/preview-external-providers.test-utils";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
  withAmbientEnv,
} from "../../shared/preview-runtime.test-utils";
import { refusedCheckoutProviders } from "../checkout/checkout-payment-host.test-utils";

/** Each caller must reject even when process settings would let an ordinary host run. */
export const checkRefusedInvoiceHosts = async (
  extraSettings: Settings,
  check: (input: {
    readonly label: string;
    readonly host: Layer.Layer<never>;
  }) => Promise<void>
) => {
  const validRuntime = runtimeFor(1878, "api");
  const workerRuntime = runtimeFor(1878, "tasks-worker");
  const validSettings = {
    ...runtimeSettingsFor(validRuntime),
    ...extraSettings,
  };
  const workerHarness = makePreviewHarness("worker-invoices");
  const partialHarness = makePreviewHarness("partial-invoices");
  const unconfiguredHarness = makePreviewHarness("unconfigured-invoices");
  const shadowedHarness = makePreviewHarness("shadowed-invoices");

  const forgedUndefinedProviders: Layer.Layer<PreviewExternalProviders> =
    Reflect.apply(Layer.succeed, undefined, [
      PreviewExternalProviders,
      undefined,
    ]);
  const forgedUndefinedPublication: Layer.Layer<PreviewTaskPublication> =
    Reflect.apply(Layer.succeed, undefined, [
      PreviewTaskPublication,
      undefined,
    ]);
  const forgedPublication: Layer.Layer<PreviewTaskPublication> = Reflect.apply(
    Layer.succeed,
    undefined,
    [PreviewTaskPublication, {}]
  );
  const validPublicationOnly = previewTaskPublication({
    binding: bindingFor(validRuntime),
    role: "api",
    access: {
      get: Effect.die("Unexpected publication"),
      invalidate: () => Effect.die("Unexpected invalidation"),
    },
    transport: Object.assign(
      () => Promise.reject(new Error("transport must stay unused")),
      { preconnect: globalThis.fetch.preconnect }
    ),
  });

  const cases: readonly {
    readonly label: string;
    readonly host: Layer.Layer<never>;
  }[] = [
    {
      label: "previewExternalProviders(undefined) alone with ambient env",
      host: previewExternalProviders(undefined),
    },
    {
      label: "previewTaskPublication(undefined) alone with ambient env",
      host: previewTaskPublication(undefined),
    },
    {
      label:
        "previewTaskPublication(undefined) alone with explicit valid settings",
      host: Layer.merge(
        previewTaskPublication(undefined),
        configured(validSettings)
      ),
    },
    {
      label: "valid previewTaskPublication alone without providers",
      host: Layer.merge(validPublicationOnly, configured(validSettings)),
    },
    {
      label: "forged undefined PreviewExternalProviders",
      host: Layer.merge(forgedUndefinedProviders, configured(validSettings)),
    },
    {
      label: "forged undefined PreviewTaskPublication",
      host: Layer.merge(forgedUndefinedPublication, configured(validSettings)),
    },
    {
      label: "forged PreviewTaskPublication without PreviewExternalProviders",
      host: Layer.merge(forgedPublication, configured(validSettings)),
    },
    {
      label: "tasks-worker with valid dotypos provider",
      host: Layer.merge(
        previewExternalProviders({
          binding: bindingFor(workerRuntime),
          role: "tasks-worker",
          dotypos: workerHarness.dotypos,
        }),
        configured({
          ...runtimeSettingsFor(workerRuntime),
          ...extraSettings,
        })
      ),
    },
    {
      label: "partial api with dotypos but without mock checkout payment",
      host: Layer.merge(
        previewExternalProviders({
          binding: bindingFor(validRuntime),
          role: "api",
          dotypos: partialHarness.dotypos,
        }),
        configured(validSettings)
      ),
    },
    {
      label:
        "valid PreviewExternalProviders with absent ConfigProvider despite matching ambient env",
      host: previewExternalProviders({
        binding: bindingFor(validRuntime),
        role: "api",
        checkoutPayment: "mock",
        dotypos: unconfiguredHarness.dotypos,
      }),
    },
    {
      label:
        "inner previewExternalProviders(undefined) shadowing outer valid API providers",
      host: Layer.mergeAll(
        previewExternalProviders({
          binding: bindingFor(validRuntime),
          role: "api",
          checkoutPayment: "mock",
          dotypos: shadowedHarness.dotypos,
        }),
        previewExternalProviders(undefined),
        configured(validSettings)
      ),
    },
    ...refusedCheckoutProviders().map((entry, index) => ({
      label: `refusedCheckoutProviders[${index}]`,
      host: Layer.merge(
        entry.providers,
        configured({
          ...entry.settings,
          ...extraSettings,
        })
      ),
    })),
  ];
  await withAmbientEnv(validSettings, async () => {
    for (const entry of cases) await check(entry);
  });

  expect(workerHarness.builds.dotypos).toBe(0);
  expect(partialHarness.builds.dotypos).toBe(0);
  expect(unconfiguredHarness.builds.dotypos).toBe(0);
  expect(shadowedHarness.builds.dotypos).toBe(0);
};
