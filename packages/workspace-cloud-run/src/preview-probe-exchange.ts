import { Context, Data, Effect, Option, Schema, Stream } from "effect";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import type { PreviewEnvironmentProof } from "./preview-environment-proof";
import {
  PreviewPublicOrigin,
  previewProbePath,
  previewRpcPath,
} from "./preview-generation";
import {
  isDirectPreviewResponse,
  previewRevisionHeaders,
  verifyPreviewProbeResponse,
} from "./preview-probe-response";
import { previewProbeTarget } from "./preview-probe-target";
import {
  type PreviewProofTarget,
  previewProofIdentity,
  snapshotProofTarget,
} from "./preview-proof-target";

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
) => Promise<Response> | Effect.Effect<Response, PreviewProbeFailure>;

export const previewProbeTimeoutMs = 15_000;
export const previewProbeBodyLimitBytes = 8 * 1024;

const jsonContentType =
  /^application\/json(?:[ \t]*;[ \t]*charset=(?:utf-8|"utf-8"))?$/i;
const decodeJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Unknown)
);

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

/** Sends one probe request to `url`; it owns any authentication. */
type ProbeSend = (
  url: string,
  init: RequestInit
) => ReturnType<PreviewProbeTransport>;

interface ProbeRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly expected: PreviewProofTarget;
}

/** One scoped, bounded request and body read against one approved URL. */
const scopedExchange = (request: ProbeRequest, send: ProbeSend) =>
  HttpClient.withScope(probeClient(send))
    .get(request.url, {
      headers: { ...request.headers, accept: "application/json" },
    })
    .pipe(
      Effect.mapError(() => new PreviewProbeFailure({ reason: "transport" })),
      Effect.flatMap((reply) =>
        verifyReply({ reply, url: request.url, expected: request.expected })
      ),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: previewProbeTimeoutMs,
        orElse: () =>
          Effect.fail(new PreviewProbeFailure({ reason: "timeout" })),
      })
    );

type FrontendInput = Parameters<typeof previewProbeTarget>[0];

// Bind the deployment and tagged API once. Repeating the Effect performs a
// new bounded request without retaining the environment or the database URL.
const bindApi = (input: FrontendInput) => {
  try {
    const expected = snapshotProofTarget(input.expected);
    const { env, databaseUrl, deploymentOrigin } = input;
    const target = previewProbeTarget({
      expected,
      env,
      databaseUrl,
      deploymentOrigin,
    });
    if (!target) return undefined;
    const exchange = Effect.flatMap(PreviewProbeTransportService, (transport) =>
      scopedExchange(
        { url: target.url, headers: target.requestHeaders, expected },
        (url, init) =>
          transport({
            invoker: target.invoker,
            audience: target.audience,
            url,
            init,
          })
      )
    );
    return { url: `${deploymentOrigin}${previewProbePath}`, exchange, target };
  } catch {
    return undefined;
  }
};

/** Bind a frontend URL to a repeatable API check without exposing the API target. */
export const bindPreviewProbe = (input: FrontendInput) => {
  const binding = bindApi(input);
  return binding && { url: binding.url, exchange: binding.exchange };
};

const verifiedExchange = (input: FrontendInput) =>
  Effect.suspend(() => {
    const binding = bindApi(input);
    return binding
      ? Effect.map(binding.exchange, (proof) => ({
          proof,
          target: binding.target,
        }))
      : Effect.fail(new PreviewProbeFailure({ reason: "target" }));
  });

/**
 * Ask the PR's protected frontend deployment for its backend proof. The caller
 * passes the independently approved binding and a transport that owns any
 * authentication. The frontend receives no identity hints.
 */
export const exchangePreviewFrontendProbe = (
  input: {
    readonly expected: PreviewProofTarget;
    readonly deploymentOrigin: string;
  },
  send: (url: string, init: RequestInit) => Promise<Response>
): Effect.Effect<PreviewEnvironmentProof, PreviewProbeFailure> =>
  prepareFrontend(input).pipe(
    Effect.flatMap((request) => scopedExchange(request, send))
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
          expectedResponseHeaders: previewRevisionHeaders(proof),
        }) as const
    )
  );

const transportFailure = () => new PreviewProbeFailure({ reason: "transport" });

/** Keep the probe's deadline while waiting on a fetch that can resolve after cancellation. */
export const sendPreviewProbe = (
  send: () => ReturnType<PreviewProbeTransport>,
  signal: RequestInit["signal"]
): Effect.Effect<Response, PreviewProbeFailure> =>
  Effect.suspend(() => {
    const pending = send();
    if (Effect.isEffect(pending)) return pending;
    return Effect.tryPromise({
      try: async () => {
        const response = await pending;
        if (signal?.aborted)
          void response.body?.cancel().catch(() => undefined);
        return response;
      },
      catch: transportFailure,
    });
  }).pipe(Effect.catchDefect(() => Effect.fail(transportFailure())));

// Only an explicitly provided transport can send a request. It owns authentication.
const probeClient = (send: ProbeSend) =>
  HttpClient.make((request, url, signal) =>
    sendPreviewProbe(
      () =>
        send(url.href, {
          method: request.method,
          headers: request.headers,
          signal,
          credentials: "omit",
          cache: "no-store",
          redirect: "error",
        }),
      signal
    ).pipe(
      Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
      Effect.mapError(
        () =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request }),
          })
      )
    )
  );

const verifyReply = ({
  reply,
  url,
  expected,
}: {
  reply: HttpClientResponse.HttpClientResponse;
  url: string;
  expected: PreviewProofTarget;
}) => {
  const response = Option.getOrUndefined(HttpClientResponse.toWeb(reply));
  if (!response) return Effect.fail(protocol);
  return Effect.try({
    try: () => {
      if (!validateReply(response, url)) return undefined;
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
  if (!isDirectPreviewResponse(response, url)) return false;
  const declared = response.headers.get("content-length");
  return (
    response.status === 200 &&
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

const prepareFrontend = (input: {
  readonly expected: PreviewProofTarget;
  readonly deploymentOrigin: string;
}) =>
  Effect.try({
    try: () => {
      const { expected: trusted, deploymentOrigin } = input;
      const expected = snapshotProofTarget(trusted);
      if (
        !previewProofIdentity(expected) ||
        !Schema.is(PreviewPublicOrigin)(deploymentOrigin)
      )
        return undefined;
      return {
        url: `${deploymentOrigin}${previewProbePath}`,
        headers: {},
        expected,
      };
    },
    catch: () => new PreviewProbeFailure({ reason: "target" }),
  }).pipe(
    Effect.filterOrFail(
      (request) => request !== undefined,
      () => new PreviewProbeFailure({ reason: "target" })
    )
  );
