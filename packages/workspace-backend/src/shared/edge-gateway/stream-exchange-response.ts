import {
  forwardedExchangeResponseHeaders,
  type GatewaySurfaceRejected,
  type HttpExchangeChunk,
} from "@deskohub/workspace-rpc";
import { Effect, Exit, Stream } from "effect";

type ExchangeChunk = typeof HttpExchangeChunk.Type;

const responseChunks = (response: Response): Stream.Stream<ExchangeChunk> => {
  const head = Stream.succeed<ExchangeChunk>({
    _tag: "Head",
    status: response.status,
    headers: forwardedExchangeResponseHeaders(response.headers),
  });
  const { body } = response;
  if (body === null) return head;
  return Stream.concat(
    head,
    Stream.fromReadableStream({
      evaluate: () => body,
      onError: (cause) => cause,
    }).pipe(
      Stream.orDie,
      Stream.map((bytes): ExchangeChunk => ({ _tag: "Body", bytes }))
    )
  );
};

/**
 * Streams a web handler's response as a `Head` frame followed by `Body`
 * frames. The handler receives an abort signal that fires when the stream is
 * interrupted, whether it is still waiting for the response or reading the
 * body, so a client disconnect cancels the in-flight handler.
 */
export const streamExchangeResponse = (
  respond: (signal: AbortSignal) => Promise<Response>
): Stream.Stream<ExchangeChunk, GatewaySurfaceRejected> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const controller = new AbortController();
      const abort = Effect.sync(() => controller.abort());
      // Closes with the stream, so an interrupt while reading the body
      // aborts the handler too.
      yield* Effect.addFinalizer((exit) =>
        Exit.hasInterrupts(exit) ? abort : Effect.void
      );
      const response = yield* Effect.promise(() =>
        respond(controller.signal)
      ).pipe(Effect.onInterrupt(() => abort));
      return responseChunks(response);
    })
  );
