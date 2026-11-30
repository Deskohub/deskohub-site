import "server-only";

import {
  forwardedExchangeRequestHeaders,
  GatewaySurfaceRejected,
  type HttpExchangeChunk,
  HttpExchangeRequest,
  type HttpExchangeSurface,
  httpExchangePolicies,
} from "@deskohub/workspace-rpc";
import { Data, Effect, Schema, Stream } from "effect";

export class ExchangeBodyTooLarge extends Data.TaggedError(
  "ExchangeBodyTooLarge"
) {}

export class ExchangeBodyInvalid extends Data.TaggedError(
  "ExchangeBodyInvalid"
) {}

/** The backend stream ended, failed or sent frames out of order. */
export class ExchangeStreamInvalid extends Data.TaggedError(
  "ExchangeStreamInvalid"
) {}

const readCapped = async (body: ReadableStream<Uint8Array>, limit: number) => {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        void reader.cancel().catch(() => undefined);
        throw new ExchangeBodyTooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
};

/** Reads the request body, refusing it once it passes `limit` bytes. */
const readExchangeBody = (request: Request, limit: number) => {
  const { body } = request;
  if (body === null) return Effect.succeed(undefined);
  return Effect.tryPromise({
    try: () => readCapped(body, limit),
    catch: (cause) =>
      cause instanceof ExchangeBodyTooLarge ? cause : new ExchangeBodyInvalid(),
  });
};

type ExchangeHeaders = readonly (readonly [string, string])[];

/**
 * Builds the gateway exchange for `request` under its surface policy.
 * `trustedHeaders` are headers Vercel computes itself, after the body is
 * read; they go first and are never taken from the caller.
 */
export const exchangeRequest = Effect.fnUntraced(function* <
  E = never,
  R = never,
>(
  request: Request,
  surface: HttpExchangeSurface,
  trustedHeaders: Effect.Effect<ExchangeHeaders, E, R> = Effect.succeed([])
) {
  const url = new URL(request.url);
  const body = yield* readExchangeBody(
    request,
    httpExchangePolicies[surface].bodyLimit
  );
  const trusted = yield* trustedHeaders;
  return yield* Schema.decodeUnknownEffect(HttpExchangeRequest)({
    surface,
    method: request.method,
    pathAndQuery: url.pathname + url.search,
    headers: [
      ...trusted,
      ...forwardedExchangeRequestHeaders(surface, request.headers),
    ],
    body,
  });
});

export const exchangeResponseHeaders = (headers: ExchangeHeaders) => {
  const result = new Headers();
  for (const [name, value] of headers) result.append(name, value);
  return result;
};

const hasNoBody = (request: Request, status: number) =>
  request.method === "HEAD" || [204, 205, 304].includes(status);

/** A buffered exchange response, without a body where HTTP forbids one. */
export const exchangeResponse = (
  request: Request,
  status: number,
  headers: Headers,
  body: Uint8Array
) =>
  new Response(hasNoBody(request, status) ? null : new Uint8Array(body), {
    status,
    headers,
  });

/** A failure while forwarding an exchange through the gateway. */
export type ExchangeFailure =
  | GatewaySurfaceRejected
  | ExchangeBodyTooLarge
  | ExchangeBodyInvalid
  | ExchangeStreamInvalid;

/** The caller-facing status for a forwarding failure. */
export const exchangeFailureStatus = (error: ExchangeFailure) => {
  if (error instanceof GatewaySurfaceRejected) return 404;
  if (error instanceof ExchangeBodyTooLarge) return 413;
  return 503;
};

/**
 * Turns a streamed exchange into a streaming `Response`. The first frame must
 * be `Head`; later `Body` frames become the response body. Aborting
 * `request.signal` or cancelling the body interrupts `chunks`, which ends the
 * RPC stream. A failure before the head maps through `exchangeFailureStatus`.
 */
export const streamedExchangeResponse = Effect.fnUntraced(function* <E, R>(
  request: Request,
  chunks: Stream.Stream<typeof HttpExchangeChunk.Type, E, R>
) {
  const context = yield* Effect.context<R>();
  const reader = Stream.toReadableStreamWith(chunks, context, {
    signal: request.signal,
  }).getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  const first = yield* Effect.tryPromise({
    try: (signal) => {
      signal.addEventListener("abort", cancel, { once: true });
      return reader.read();
    },
    catch: (cause) =>
      cause instanceof GatewaySurfaceRejected
        ? cause
        : new ExchangeStreamInvalid(),
  });
  if (first.done || first.value._tag !== "Head") {
    cancel();
    return yield* new ExchangeStreamInvalid();
  }
  const { status, headers } = first.value;
  if (hasNoBody(request, status)) {
    cancel();
    return new Response(null, {
      status,
      headers: exchangeResponseHeaders(headers),
    });
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await reader.read();
      if (next.done) controller.close();
      else if (next.value._tag === "Body") controller.enqueue(next.value.bytes);
      else {
        cancel();
        controller.error(new ExchangeStreamInvalid());
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(body, {
    status,
    headers: exchangeResponseHeaders(headers),
  });
});
