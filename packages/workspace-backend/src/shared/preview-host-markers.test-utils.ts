import { Effect, Layer } from "effect";
import {
  disabledPreviewTaskPublication,
  PreviewTaskPublication,
  previewTaskPublication,
} from "./backend/queue/preview-task-publication";
import {
  PreviewExternalProviders,
  previewExternalProviders,
} from "./preview-external-providers";
import { makePreviewHarness } from "./preview-external-providers.test-utils";
import {
  bindingFor,
  type Runtime,
  runtimeFor,
} from "./preview-runtime.test-utils";
import {
  ordinaryWorkspaceHost,
  type WorkspaceHost,
  workspaceHost,
} from "./workspace-host";

/** What an ordinary host states. A test whose settings contradict it dies. */
export const ordinaryHostStatement = Layer.orDie(ordinaryWorkspaceHost);

/**
 * What an installed preview states beside its external providers when it
 * publishes no tasks.
 */
export const installedPreviewStatement = (
  binding: Uint8Array,
  role: "api" | "tasks-worker" = "api"
) =>
  Layer.merge(
    workspaceHost("installed-preview"),
    disabledPreviewTaskPublication({ binding, role })
  );

export const validTaskPublicationFor = (
  runtime: Runtime,
  role: "api" | "tasks-worker"
): Layer.Layer<PreviewTaskPublication> =>
  previewTaskPublication({
    binding: bindingFor(runtime),
    role,
    access: {
      get: Effect.die("unexpected publication"),
      invalidate: () => Effect.die("unexpected invalidation"),
    },
    transport: Object.assign(
      () => Promise.reject(new Error("task transport must stay unused")),
      { preconnect: globalThis.fetch.preconnect }
    ),
  });

const installation = runtimeFor(1878, "api");
/** Hosts that answer no guarded customer read, over an ordinary host's settings. */
export const refusedHosts: readonly {
  readonly name: string;
  readonly layer: Layer.Layer<WorkspaceHost>;
}[] = [
  { name: "an unproven host", layer: workspaceHost("unproven") },
  {
    name: "an ordinary host holding part of a preview",
    layer: Layer.merge(
      ordinaryHostStatement,
      validTaskPublicationFor(installation, "api")
    ),
  },
  {
    name: "a preview without its providers",
    layer: installedPreviewStatement(bindingFor(installation)),
  },
];

export const forgedProviders = (
  ...service: unknown[]
): Layer.Layer<PreviewExternalProviders> =>
  Reflect.apply(Layer.succeed, undefined, [
    PreviewExternalProviders,
    ...service,
  ]);

export const forgedPublication = (
  ...service: unknown[]
): Layer.Layer<PreviewTaskPublication> =>
  Reflect.apply(Layer.succeed, undefined, [PreviewTaskPublication, ...service]);

const untypedProviders = (
  ...args: unknown[]
): Layer.Layer<PreviewExternalProviders> =>
  Reflect.apply(previewExternalProviders, undefined, args);

export const untypedPublication = (
  ...args: unknown[]
): Layer.Layer<PreviewTaskPublication> =>
  Reflect.apply(previewTaskPublication, undefined, args);

export const allPreviewMarkerCases = (
  runtime: Runtime
): readonly { readonly name: string; readonly layer: Layer.Layer<never> }[] => {
  const sibling = runtimeFor(18780, "api");
  const worker = runtimeFor(1878, "tasks-worker");
  const validApiProviders = previewExternalProviders({
    binding: bindingFor(runtime),
    role: "api",
    dotypos: makePreviewHarness("preview analytics").dotypos,
    checkoutPayment: "mock",
  });
  const validApiPublication = validTaskPublicationFor(runtime, "api");
  return [
    { name: "PreviewExternalProviders valid api", layer: validApiProviders },
    {
      name: "PreviewExternalProviders omitted providers",
      layer: previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
      }),
    },
    {
      name: "PreviewExternalProviders worker",
      layer: previewExternalProviders({
        binding: bindingFor(worker),
        role: "tasks-worker",
      }),
    },
    {
      name: "PreviewExternalProviders mismatched binding",
      layer: previewExternalProviders({
        binding: bindingFor(sibling),
        role: "api",
      }),
    },
    {
      name: "PreviewExternalProviders undefined",
      layer: previewExternalProviders(undefined),
    },
    {
      name: "PreviewExternalProviders malformed",
      layer: untypedProviders({
        binding: bindingFor(runtime),
        role: "api",
        checkoutPayment: "nexi",
      }),
    },
    {
      name: "PreviewExternalProviders forged empty object",
      layer: forgedProviders({}),
    },
    {
      name: "PreviewExternalProviders forged undefined",
      layer: forgedProviders(undefined),
    },
    { name: "PreviewTaskPublication valid api", layer: validApiPublication },
    {
      name: "PreviewTaskPublication valid worker",
      layer: validTaskPublicationFor(worker, "tasks-worker"),
    },
    {
      name: "PreviewTaskPublication undefined",
      layer: previewTaskPublication(undefined),
    },
    {
      name: "PreviewTaskPublication partial binding",
      layer: untypedPublication({ binding: bindingFor(runtime), role: "api" }),
    },
    {
      name: "PreviewTaskPublication forged empty object",
      layer: forgedPublication({}),
    },
    {
      name: "PreviewTaskPublication forged undefined",
      layer: forgedPublication(undefined),
    },
    {
      name: "full installed preview (both valid markers)",
      layer: Layer.merge(validApiProviders, validApiPublication),
    },
    {
      name: "both markers with malformed publication",
      layer: Layer.merge(validApiProviders, previewTaskPublication(undefined)),
    },
    {
      name: "both markers with malformed providers",
      layer: Layer.merge(
        previewExternalProviders(undefined),
        validApiPublication
      ),
    },
  ] as const;
};
