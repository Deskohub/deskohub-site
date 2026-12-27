import { expect, test } from "bun:test";
import { Config, ConfigProvider, Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { toWebHandler } from "./web-handler";

test("the web handler builds both the host and the API with the supplied configuration", async () => {
  const configuration = ConfigProvider.fromUnknown({});
  const settings: {
    layer: string;
    configured: boolean;
    checkout: boolean;
    calendar: boolean;
  }[] = [];
  const observe = (layer: string) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const current = yield* ConfigProvider.ConfigProvider;
        const checkout = yield* Config.option(
          Config.String("CHECKOUT_PAY_STATE_KEYS")
        );
        const calendar = yield* Config.option(
          Config.String("GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID")
        );
        settings.push({
          layer,
          configured: current === configuration,
          checkout: Option.isSome(checkout),
          calendar: Option.isSome(calendar),
        });
      }).pipe(Effect.orDie)
    );
  const handler = toWebHandler(
    Layer.mergeAll(
      observe("api"),
      HttpRouter.add("GET", "/", Effect.succeed(HttpServerResponse.empty()))
    ),
    {
      configuration: ConfigProvider.layer(configuration),
      layer: observe("host"),
      memoMap: Layer.makeMemoMapUnsafe(),
    }
  );

  const response = await handler(
    new Request("https://workspace.example.test/")
  );

  expect(response.status).toBe(204);
  expect(settings).toHaveLength(2);
  expect(settings).toEqual(
    expect.arrayContaining([
      { layer: "api", configured: true, checkout: false, calendar: false },
      { layer: "host", configured: true, checkout: false, calendar: false },
    ])
  );
});
