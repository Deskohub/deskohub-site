import { describe, expect, test } from "bun:test";
import { Config, Effect, Layer } from "effect";
import { onCustomerApiHost } from "./preview-host-configuration";
import {
  allPreviewMarkerCases,
  validTaskPublicationFor,
} from "./preview-host-markers.test-utils";
import {
  configured,
  runtimeFor,
  runtimeSettingsFor,
} from "./preview-runtime.test-utils";

const runtime = runtimeFor(1878, "api");

/** Reads one host setting, and reports whether the read ran at all. */
const readOn = async (host: Layer.Layer<never>) => {
  let reads = 0;
  const result = await Effect.runPromise(
    onCustomerApiHost(
      Effect.tap(Config.String("DATABASE_URL"), () =>
        Effect.sync(() => {
          reads += 1;
        })
      )
    ).pipe(Effect.result, Effect.provide(host))
  );
  return { reads, answered: result._tag === "Success" };
};

describe("the host a customer read runs on", () => {
  test("an ordinary host reads with its own settings", async () => {
    expect(
      await readOn(configured({ DATABASE_URL: "postgres://ordinary.test" }))
    ).toEqual({ reads: 1, answered: true });
  });

  const verified = new Set([
    "PreviewExternalProviders valid api",
    "full installed preview (both valid markers)",
    "both markers with malformed publication",
  ]);

  test.each(
    allPreviewMarkerCases(runtime).map(({ name, layer }) => ({
      name,
      layer,
      answered: verified.has(name),
    }))
  )("$name answers: $answered", async ({ layer, answered }) => {
    expect(
      await readOn(Layer.merge(layer, configured(runtimeSettingsFor(runtime))))
    ).toEqual({ reads: answered ? 1 : 0, answered });
  });

  test("installation evidence with production settings is refused", async () => {
    const production = configured({
      WORKSPACE_DEPLOYMENT_STAGE: "production",
      DATABASE_URL: "postgres://ordinary.test",
    });
    const [installed] = allPreviewMarkerCases(runtime);
    if (!installed) throw new Error("Missing the installed marker");
    for (const marker of [
      installed.layer,
      validTaskPublicationFor(runtime, "api"),
    ]) {
      expect(await readOn(Layer.merge(marker, production))).toEqual({
        reads: 0,
        answered: false,
      });
    }
  });
});
