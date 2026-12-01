import { describe, expect, test } from "bun:test";
import { Context, Effect, Layer } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { routerRequestContext } from "./router-request-context";
import { toWebHandler } from "./web-handler";

const RequestMarker = Context.Reference("test/RequestMarker", {
  defaultValue: (): string | null => null,
});

const handle = toWebHandler(
  Layer.mergeAll(
    HttpRouter.add(
      "GET",
      "/marker",
      Effect.map(RequestMarker, (marker) =>
        HttpServerResponse.text(marker ?? "none")
      )
    ),
    routerRequestContext(
      (headers) =>
        <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(effect, RequestMarker, headers.get("x-marker"))
    )
  ),
  { layer: Layer.empty, memoMap: Layer.makeMemoMapUnsafe() }
);

const markerOf = (marker: string) =>
  handle(
    new Request("https://workspace.deskohub.test/marker", {
      headers: { "x-marker": marker },
    })
  ).then((response) => response.text());

describe("routerRequestContext", () => {
  test("serves each of several concurrent requests in its own context", async () => {
    const markers = ["first", "second", "third"];

    expect(await Promise.all(markers.map(markerOf))).toEqual(markers);
  });
});
