// Common limits for first-create providers. The provider-specific handler
// must match the entire destination and operation before calling exchange.
// Do not forward the incoming URL, headers or body as a generic proxy.
import { previewSandboxProject } from "@deskohub/workspace-cloud-run/preview-environment";
import {
  accessTokenPattern,
  readBoundedBody,
} from "@deskohub/workspace-cloud-run/preview-provider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

const requestTimeout = "30 seconds";
const authorizationTimeout = "30 seconds";
const maxRequestBytes = 16 * 1024;
const maxResponseBytes = 64 * 1024;

const notFoundSchema = Schema.Struct({
  error: Schema.Struct({
    code: Schema.Literal(404),
    status: Schema.Literal("NOT_FOUND"),
  }),
});

export const decodeNotFound = Schema.decodeUnknownOption(
  Schema.fromJsonString(notFoundSchema)
);
const decodeToken = Schema.decodeUnknownOption(
  Schema.String.check(Schema.isPattern(accessTokenPattern))
);

/** Reads at most `limit` bytes of UTF-8; more, or invalid text, refuses. */
const readBounded = <E>(
  message: Request | Response,
  limit: number,
  refused: () => E
) =>
  Effect.tryPromise({
    try: async (signal) =>
      new TextDecoder("utf-8", { fatal: true }).decode(
        await readBoundedBody(message, limit, signal)
      ),
    catch: refused,
  });

export const jsonResponse = (status: number, text: string) =>
  new Response(text, {
    status,
    headers: { "content-type": "application/json" },
  });

/** Google's NOT_FOUND, without anything from Google's own answer. */
export const notFoundResponse = () =>
  jsonResponse(
    404,
    JSON.stringify({
      error: { code: 404, message: "Not found", status: "NOT_FOUND" },
    })
  );

export interface PreviewProviderInput {
  readonly prNumber: number;
  readonly accessToken: Redacted.Redacted<string>;
  readonly request: (url: string, init: RequestInit) => Promise<Response>;
}

export const previewProviderFields = {
  prNumber: Schema.Int,
  accessToken: Schema.declare(
    (u): u is PreviewProviderInput["accessToken"] =>
      Redacted.isRedacted(u) && Option.isSome(decodeToken(Redacted.value(u)))
  ),
  request: Schema.declare(
    (u): u is PreviewProviderInput["request"] => u instanceof Function
  ),
};

export const previewProviderHttp = <E>(
  input: PreviewProviderInput,
  refused: () => E
) => {
  if (
    !(input.request instanceof Function) ||
    !Redacted.isRedacted(input.accessToken)
  )
    return undefined;
  const token = decodeToken(Redacted.value(input.accessToken));
  if (Option.isNone(token)) return undefined;
  const bearer = `Bearer ${token.value}`;
  const send = input.request;
  const refuse = Effect.fail(refused());
  const incoming = Effect.fn("PreviewProvider.incoming")(function* (
    resource: RequestInfo | URL,
    init?: RequestInit
  ) {
    const request = yield* Effect.try({
      try: () => new Request(resource, init),
      catch: refused,
    });
    const url = yield* Effect.try({
      try: () => new URL(request.url),
      catch: refused,
    });
    const quotaProject = request.headers.get("x-goog-user-project");
    if (
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== "" ||
      request.headers.get("authorization") !== bearer ||
      (quotaProject !== null && quotaProject !== previewSandboxProject)
    ) {
      return yield* refuse;
    }
    const body = yield* readBounded(request, maxRequestBytes, refused);
    return { url, body, method: request.method };
  });
  const permission = Effect.fn("PreviewProvider.permission")(function* (
    authorize: () => Promise<boolean>
  ) {
    const allowed = yield* Effect.tryPromise({
      try: () => authorize(),
      catch: refused,
    }).pipe(
      Effect.timeoutOrElse({
        duration: authorizationTimeout,
        orElse: () => refuse,
      })
    );
    if (allowed !== true) return yield* refuse;
  });
  /** Sends one request to Google and reads its bounded answer. */
  const exchange = (
    method: "GET" | "POST" | "PATCH",
    url: string,
    body?: string
  ): Effect.Effect<{ readonly status: number; readonly text: string }, E> =>
    Effect.tryPromise({
      try: (signal) =>
        send(url, {
          method,
          headers:
            body === undefined
              ? { authorization: bearer, accept: "application/json" }
              : {
                  authorization: bearer,
                  accept: "application/json",
                  "content-type": "application/json",
                },
          body,
          redirect: "error",
          signal,
        }),
      catch: refused,
    }).pipe(
      Effect.flatMap((response) =>
        !(response instanceof Response) ||
        response.redirected ||
        response.type === "opaqueredirect" ||
        (response.status >= 300 && response.status < 400)
          ? refuse
          : readBounded(response, maxResponseBytes, refused).pipe(
              Effect.map((text) => ({ status: response.status, text }))
            )
      ),
      Effect.timeoutOrElse({
        duration: requestTimeout,
        orElse: () => refuse,
      })
    );

  return { incoming, permission, exchange };
};
