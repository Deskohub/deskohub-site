import { Context, Effect, Exit, Layer, Logger, Scope } from "effect";
import { HttpServer } from "effect/http";
import {
  type PreviewServiceServerDependencies,
  previewServiceServer,
} from "./preview-service-server";

/** A synthetic revision has its own HTTP listener for exactly its test lifetime. */
export const startPreviewTestServer = async <E>(
  env: Readonly<Record<string, string | undefined>>,
  dependencies: PreviewServiceServerDependencies<E>
) => {
  const scope = Scope.makeUnsafe();
  const dispose = () => Effect.runPromise(Scope.close(scope, Exit.void));
  try {
    const server = previewServiceServer(env, dependencies).pipe(
      Layer.provide(Logger.layer([]))
    );
    const context = await Effect.runPromise(
      Layer.buildWithScope(server, scope)
    );
    const { address } = Context.get(context, HttpServer.HttpServer);
    const listener = HttpServer.formatAddress(address);
    if (!/^http:\/\/127\.0\.0\.1:[1-9]\d*$/.test(listener))
      throw new Error("Missing local preview listener");

    // Keep the virtual service origin for the caller's checks. Only the path
    // and query cross to the loopback socket. Never follow a redirect.
    const handler = async (request: Request) => {
      const { pathname, search } = new URL(request.url);
      const response = await fetch(listener + pathname + search, {
        method: request.method,
        headers: request.headers,
        body: request.body ? await request.arrayBuffer() : undefined,
        redirect: "manual",
        signal: request.signal,
      });
      return new Response(response.body, {
        headers: response.headers,
        status: response.status,
      });
    };
    return { listener, handler, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
};
