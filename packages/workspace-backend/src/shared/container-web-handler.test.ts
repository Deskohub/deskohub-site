import { expect, test } from "bun:test";
import {
  ConfigProvider,
  Context,
  Effect,
  Layer,
  Logger,
  Option,
  References,
} from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import {
  PreviewTaskPublication,
  previewTaskPublication,
} from "./backend/queue/preview-task-publication";
import { containerWebHandlerHost } from "./container-web-handler";
import {
  PreviewExternalProviders,
  previewExternalProviders,
} from "./preview-external-providers";
import { recordServerSpans } from "./recording-tracer.test-utils";
import { toWebHandler } from "./web-handler";

class OuterRequest extends Context.Service<OuterRequest, string>()(
  "test/OuterRequest"
) {}

for (const preview of [true, false]) {
  test(`the nested ${preview ? "preview" : "ordinary"} API inherits configuration, logging and tracing without the outer request`, async () => {
    const configuration = ConfigProvider.fromUnknown({});
    const spans = recordServerSpans();
    const loggers = new Set<Logger.Logger<unknown, unknown>>();
    const { host, publication, providers } = await Effect.runPromise(
      Effect.gen(function* () {
        return {
          host: yield* containerWebHandlerHost,
          publication: yield* Effect.serviceOption(PreviewTaskPublication),
          providers: yield* Effect.serviceOption(PreviewExternalProviders),
        };
      }).pipe(
        Effect.withSpan("outer"),
        Effect.provideService(ConfigProvider.ConfigProvider, configuration),
        Effect.provideService(OuterRequest, "outer"),
        Effect.provideService(Logger.CurrentLoggers, loggers),
        Effect.provideService(References.MinimumLogLevel, "Warning"),
        Effect.provide(
          preview
            ? Layer.mergeAll(
                spans.layer,
                previewTaskPublication(undefined),
                previewExternalProviders(undefined)
              )
            : spans.layer
        )
      )
    );
    expect(Option.isSome(publication)).toBe(preview);
    expect(Option.isSome(providers)).toBe(preview);
    const handler = toWebHandler(
      HttpRouter.add(
        "GET",
        "/",
        Effect.gen(function* () {
          const active = yield* Effect.serviceOption(PreviewTaskPublication);
          const activeProviders = yield* Effect.serviceOption(
            PreviewExternalProviders
          );
          return HttpServerResponse.jsonUnsafe({
            parentRequest: Option.isSome(
              yield* Effect.serviceOption(OuterRequest)
            ),
            configured:
              (yield* ConfigProvider.ConfigProvider) === configuration,
            logging: (yield* Logger.CurrentLoggers) === loggers,
            minimum: yield* References.MinimumLogLevel,
            preview: Option.isSome(active),
            sameTarget:
              Option.getOrUndefined(active) ===
              Option.getOrUndefined(publication),
            previewProviders: Option.isSome(activeProviders),
            sameProviders:
              Option.getOrUndefined(activeProviders) ===
              Option.getOrUndefined(providers),
          });
        })
      ),
      { ...host, memoMap: Layer.makeMemoMapUnsafe() }
    );
    const response = await handler(
      new Request("https://workspace.example.test/")
    );
    expect(spans.requests).toEqual(["GET"]);
    expect(spans.hasParent).toEqual([false]);
    expect(await response.json()).toEqual({
      parentRequest: false,
      configured: true,
      logging: true,
      minimum: "Warning",
      preview,
      sameTarget: true,
      previewProviders: preview,
      sameProviders: true,
    });
  });
}
