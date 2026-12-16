import { Context, Data, Effect, Option, Schema, Stream } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  previewGenerationHeader,
  previewRpcPath,
} from "./preview-generation";
import { verifyPreviewProbeResponse } from "./preview-probe-response";
import { previewProbeTarget } from "./preview-probe-target";
import type { PreviewProofTarget } from "./preview-proof-target";

export interface PreviewProbeRequest {
  readonly invoker: string;
  readonly audience: string;
  readonly url: string;
  readonly init: RequestInit;
}

/**
 * Sends one probe request. The caller authenticates it as `invoker` for
 * `audience`; the exchange itself never sees a credential.
 */
export type PreviewProbeTransport = (
  request: PreviewProbeRequest
) => Promise<Response>;

export const previewProbeTimeoutMs = 15_000;
export const previewProbeBodyLimitBytes = 8 * 1024;

const jsonContentType =
  /^application\/json(?:[ \t]*;[ \t]*charset=(?:utf-8|"utf-8"))?$/i;
const decodeJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Unknown)
);

const refusedTypes = new Set(["error", "opaque", "opaqueredirect"]);

export class PreviewProbeTransportService extends Context.Service<
  PreviewProbeTransportService,
  PreviewProbeTransport
>()("workspace/PreviewProbeTransport") {}

export class PreviewProbeFailure extends Data.TaggedError(
  "PreviewProbeFailure"
)<{
  readonly reason: "target" | "transport" | "protocol" | "timeout";
}> {}

const protocol = new PreviewProbeFailure({ reason: "protocol" });
type Target = NonNullable<ReturnType<typeof previewProbeTarget>>;

/** One scoped request and body read against the same approved target. */
const verifiedExchange = (input: Parameters<typeof previewProbeTarget>[0]) =>
  prepare(input).pipe(
    Effect.bind("send", () => PreviewProbeTransportService),
    Effect.bind("reply", ({ target, send }) =>
      HttpClient.withScope(probeClient(target, send))
        .get(target.url, {
          headers: { ...target.requestHeaders, accept: "application/json" },
        })
        .pipe(
          Effect.mapError(
            () => new PreviewProbeFailure({ reason: "transport" })
          )
        )
    ),
    Effect.flatMap((exchange) =>
      verifyReply(exchange).pipe(
        Effect.map((proof) => ({ proof, target: exchange.target }))
      )
    ),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: previewProbeTimeoutMs,
      orElse: () => Effect.fail(new PreviewProbeFailure({ reason: "timeout" })),
    })
  );

export const exchangePreviewProbe = (
  input: Parameters<typeof previewProbeTarget>[0]
) => verifiedExchange(input).pipe(Effect.map(({ proof }) => proof));

/** Derive RPC options only from the same exchange that verified the tagged API.
 * The caller still needs independent authorization for this invoker and audience.
 */
export const preparePreviewRpcTarget = (
  input: Parameters<typeof previewProbeTarget>[0]
) =>
  verifiedExchange(input).pipe(
    Effect.map(
      ({ target, proof }) =>
        ({
          invoker: target.invoker,
          audience: target.audience,
          url: new URL(target.url).origin,
          path: previewRpcPath,
          requestHeaders: target.requestHeaders,
          expectedResponseHeaders: {
            [previewGenerationHeader]: proof.generation,
            [backendRevisionHeader]: proof.commitSha,
            [cloudRunRevisionHeader]: proof.cloudRunRevision,
          },
        }) as const
    )
  );

// Only an explicitly provided transport can send a request. It owns authentication.
const probeClient = (target: Target, send: PreviewProbeTransport) =>
  HttpClient.make((request, url, signal) =>
    Effect.tryPromise({
      try: async () => {
        const response = await send({
          invoker: target.invoker,
          audience: target.audience,
          url: url.href,
          init: {
            method: request.method,
            headers: request.headers,
            signal,
            credentials: "omit",
            cache: "no-store",
            redirect: "error",
          },
        });
        if (signal.aborted) void response.body?.cancel().catch(() => undefined);
        return HttpClientResponse.fromWeb(request, response);
      },
      catch: () =>
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ request }),
        }),
    })
  );

const verifyReply = ({
  reply,
  target,
  expected,
}: {
  reply: HttpClientResponse.HttpClientResponse;
  target: Target;
  expected: PreviewProofTarget;
}) => {
  const response = Option.getOrUndefined(HttpClientResponse.toWeb(reply));
  if (!response) return Effect.fail(protocol);
  return Effect.try({
    try: () => {
      if (!validateReply(response, target.url)) return undefined;
      const body = response.body;
      if (!body || body.locked) return undefined;
      return { body, headers: new Headers(response.headers) };
    },
    catch: () => protocol,
  }).pipe(
    Effect.flatMap((valid) =>
      valid
        ? readProof(valid.body).pipe(
            Effect.flatMap((body) => {
              const proof = verifyPreviewProbeResponse(expected, {
                status: 200,
                headers: valid.headers,
                body,
              });
              return proof ? Effect.succeed(proof) : Effect.fail(protocol);
            })
          )
        : Effect.fail(protocol)
    ),
    // The stream releases its lock first. A transport's cancellation hook
    // must never extend the deadline or replace the original failure.
    Effect.ensuring(
      Effect.try({
        try: () => {
          void response.body?.cancel().catch(() => undefined);
        },
        catch: () => protocol,
      }).pipe(Effect.ignore)
    )
  );
};

const validateReply = (response: Response, url: string) => {
  if (
    !(response instanceof Response) ||
    Object.getPrototypeOf(response) !== Response.prototype ||
    Reflect.ownKeys(response).length > 0
  )
    return false;
  const declared = response.headers.get("content-length");
  return (
    response.status === 200 &&
    !response.redirected &&
    !refusedTypes.has(response.type) &&
    (!response.url || response.url === url) &&
    !response.bodyUsed &&
    response.body !== null &&
    jsonContentType.test(response.headers.get("content-type") ?? "") &&
    (declared === null ||
      (/^\d+$/.test(declared) &&
        Number(declared) <= previewProbeBodyLimitBytes))
  );
};

const readProof = (body: ReadableStream<Uint8Array>) => {
  const bytes = new Uint8Array(previewProbeBodyLimitBytes);
  let length = 0;
  return Stream.fromReadableStream({
    evaluate: () => body,
    onError: () => protocol,
    releaseLockOnEnd: true,
  }).pipe(
    Stream.runForEach((chunk) => {
      if (
        !(chunk instanceof Uint8Array) ||
        !chunk.byteLength ||
        chunk.byteLength > bytes.length - length
      )
        return Effect.fail(protocol);
      bytes.set(chunk, length);
      length += chunk.byteLength;
      return Effect.void;
    }),
    Effect.mapError(() => protocol),
    Effect.flatMap(() =>
      Effect.try({
        try: () =>
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            bytes.subarray(0, length)
          ),
        catch: () => protocol,
      })
    ),
    Effect.flatMap((text) =>
      Effect.fromOption(decodeJson(text)).pipe(Effect.mapError(() => protocol))
    )
  );
};

const prepare = (input: Parameters<typeof previewProbeTarget>[0]) =>
  Effect.try({
    try: () => {
      const expected = snapshotTarget(input.expected);
      const target = previewProbeTarget({
        expected,
        env: input.env,
        databaseUrl: input.databaseUrl,
        deploymentOrigin: input.deploymentOrigin,
      });
      return { expected, target };
    },
    catch: () => new PreviewProbeFailure({ reason: "target" }),
  }).pipe(
    Effect.flatMap(({ expected, target }) =>
      target
        ? Effect.succeed({ expected, target })
        : Effect.fail(new PreviewProbeFailure({ reason: "target" }))
    )
  );

/** Own copies of the trusted fields, read once, so later mutation is moot. */
const snapshotTarget = (expected: PreviewProofTarget): PreviewProofTarget => {
  const { prNumber, headRef, commitSha, deploymentId } = expected;
  const { neonBranchId, databaseEndpoint } = expected;
  return {
    prNumber,
    headRef,
    commitSha,
    deploymentId,
    neonBranchId,
    databaseEndpoint,
  };
};
