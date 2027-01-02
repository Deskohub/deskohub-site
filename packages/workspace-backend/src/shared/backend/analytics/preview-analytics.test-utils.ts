import { Effect, type Layer } from "effect";
import {
  type PreviewExternalProviders,
  previewExternalProviders,
} from "../../preview-external-providers";
import {
  forgedProviders,
  forgedPublication,
  untypedPublication,
  validTaskPublicationFor,
} from "../../preview-host-markers.test-utils";
import { runtimeFor } from "../../preview-runtime.test-utils";
import {
  type PreviewTaskPublication,
  previewTaskPublication,
} from "../queue/preview-task-publication";
export const forgedUndefinedPublication = () => forgedPublication(undefined);
const unusedTransport = Object.assign(
  () => Promise.reject(new Error("the task transport must stay unused")),
  { preconnect: globalThis.fetch.preconnect }
);
export const malformedProviders = (): Layer.Layer<PreviewExternalProviders> =>
  previewExternalProviders({
    binding: new Uint8Array([1, 2, 3]),
    role: "api",
  });

const partialProviders = (): Layer.Layer<PreviewExternalProviders> =>
  Reflect.apply(previewExternalProviders, undefined, [{ role: "api" }]);

const validPublication = (role: "api" | "tasks-worker") =>
  validTaskPublicationFor(runtimeFor(1878, role), role);
export const malformedPublication = (): Layer.Layer<PreviewTaskPublication> =>
  previewTaskPublication({
    binding: new Uint8Array([4, 5, 6]),
    role: "api",
    access: {
      get: Effect.succeed("synthetic-token"),
      invalidate: () => Effect.void,
    },
    transport: unusedTransport,
  });

const partialPublication = () => untypedPublication({ role: "api" });
export const otherPreviewMarkers = (): readonly (readonly [
  string,
  Layer.Layer<never>,
])[] => [
  ["undefined providers", previewExternalProviders(undefined)],
  ["malformed providers", malformedProviders()],
  ["partial providers", partialProviders()],
  ["forged undefined providers", forgedProviders(undefined)],
  ["valid api publication", validPublication("api")],
  ["valid worker publication", validPublication("tasks-worker")],
  ["undefined publication", previewTaskPublication(undefined)],
  ["malformed publication", malformedPublication()],
  ["partial publication", partialPublication()],
  ["forged undefined publication", forgedUndefinedPublication()],
];
