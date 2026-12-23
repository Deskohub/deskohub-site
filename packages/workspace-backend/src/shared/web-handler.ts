import { NodeHttpServer } from "@effect/platform-node";
import { ConfigProvider, Layer } from "effect";
import { HttpRouter } from "effect/http";

type HttpServices = Layer.Success<typeof NodeHttpServer.layerHttpServices>;

/** What the host adds to every handler it serves, such as Next.js. */
export interface WebHandlerHost {
  /**
   * Services available both when the API builds and when it serves requests.
   * A provider can be selected at either point.
   */
  readonly layer: Layer.Layer<never, never, HttpServices>;
  /**
   * The host's memo map. Each handler builds with its own fork of it, so
   * what the host shares stays shared while each handler's router, routes,
   * and global middleware serve only its requests.
   */
  readonly memoMap: Layer.MemoMap;
  /** Configuration shared by the host and API when the handler builds. */
  readonly configuration?: ConfigProvider.ConfigProvider;
  /** Runs for every response, for example to flush telemetry once it settles. */
  readonly onResponse?: (response: Promise<Response>) => void;
}

/**
 * Serves an Effect HTTP API to web `Request`s with Node's HTTP services and
 * the host's layers. The API builds on the first request, not when the
 * handler is made, and like a runtime is never disposed; a failed build stays
 * cached. Effect's own request logger is off; log a failure's cause before
 * mapping it to a cause-less public error.
 */
export const toWebHandler = <A, E>(
  api: Layer.Layer<A, E, HttpRouter.HttpRouter | HttpServices>,
  host: WebHandlerHost
): ((request: Request) => Promise<Response>) => {
  // A Layer that registers routes or middleware memoizes with the router it
  // was built for, so a memo map handlers shared would leave a later
  // handler's router without them.
  const memoMap = Layer.forkMemoMapUnsafe(host.memoMap);
  const configuration = host.configuration
    ? ConfigProvider.layer(host.configuration)
    : Layer.empty;
  let handler: ((request: Request) => Promise<Response>) | undefined;
  return (request) => {
    handler ??= HttpRouter.toWebHandler(
      api.pipe(
        Layer.provideMerge(host.layer),
        Layer.provide(NodeHttpServer.layerHttpServices),
        Layer.provideMerge(configuration)
      ),
      { disableLogger: true, memoMap }
    ).handler;
    const response = handler(request);
    host.onResponse?.(response);
    return response;
  };
};
