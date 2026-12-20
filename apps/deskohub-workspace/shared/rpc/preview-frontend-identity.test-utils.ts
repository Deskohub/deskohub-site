import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Effect, Redacted } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  frontendEnv,
  syntheticDatabaseUrl,
} from "./preview-cache-receiver.test-utils";
import { bindingFor } from "./preview-frontend-startup.test-utils";

/** The startup input a trusted controller hands one deployment. */
export const identityInputFor = (expected: PreviewProofTarget) => ({
  binding: bindingFor(expected),
  env: frontendEnv(expected),
  databaseUrl: Redacted.make(syntheticDatabaseUrl),
});

/** A Vercel OIDC stand-in that counts its reads. */
export const subjectTokens = (prefix: string) => {
  let reads = 0;
  return {
    get reads() {
      return reads;
    },
    getSubjectToken: () => {
      reads += 1;
      return Promise.resolve(`synthetic-vercel-oidc-${prefix}-${reads}`);
    },
  };
};

export const idTokenFor = (serial: number, deployment?: string) =>
  `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(
    JSON.stringify({
      exp: Math.floor(Date.now() / 1000) + 3600,
      serial,
      deployment,
    })
  ).toString("base64url")}.synthetic-signature`;

type Answer = (
  phase: "sts" | "iam",
  request: HttpClientRequest.HttpClientRequest
) => Effect.Effect<Response> | undefined;

/**
 * Synthetic Google STS and IAM Credentials endpoints behind an injected
 * HttpClient. Every issued ID token is unique. `answer` can replace a
 * response or die.
 */
export const fakeGoogle = (answer?: Answer) => {
  const calls: HttpClientRequest.HttpClientRequest[] = [];
  let issued = 0;
  const client = HttpClient.make((request, url) => {
    calls.push(request);
    const phase = url.hostname === "sts.googleapis.com" ? "sts" : "iam";
    const response =
      answer?.(phase, request) ??
      Effect.sync(() => {
        issued += 1;
        return phase === "sts"
          ? Response.json({ access_token: `synthetic-access-${issued}` })
          : Response.json({ token: idTokenFor(issued) });
      });
    return Effect.map(response, (web) =>
      HttpClientResponse.fromWeb(request, web)
    );
  });
  /** What each recorded request actually sent. */
  const sent = () =>
    Effect.runPromise(
      Effect.forEach(calls, (call) => HttpClientRequest.toWeb(call))
    ).then((requests) =>
      Promise.all(
        requests.map(async (request) => ({
          url: request.url,
          authorization: request.headers.get("authorization"),
          body: await request.text(),
        }))
      )
    );
  return { client, calls, sent };
};

/** The STS exchanges and IAM mints recorded so far, decoded. */
export const exchangesOf = async (google: ReturnType<typeof fakeGoogle>) => {
  const sent = await google.sent();
  return {
    sts: sent
      .filter(({ url }) => url === "https://sts.googleapis.com/v1/token")
      .map(({ body }) => Object.fromEntries(new URLSearchParams(body))),
    iam: sent
      .filter(({ url }) => url.startsWith("https://iamcredentials."))
      .map(({ url, body, authorization }) => ({
        url,
        authorization,
        body: JSON.parse(body),
      })),
  };
};
