import { describe, expect, spyOn, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { cacheInvalidationPath } from "@deskohub/workspace-cloud-run/preview-cache-callback";
import { previewGenerationHeader } from "@deskohub/workspace-cloud-run/preview-generation";
import { Effect, Redacted } from "effect";
import {
  type GoogleIdentityKeySet,
  previewCacheReceiver,
} from "./preview-cache-receiver";
import {
  frontendEnv,
  generationOf,
  makeGoogleSigner,
  originOf,
  otherDatabaseUrl,
  previewTarget,
  receiverInput,
  recordingExpiry,
  syntheticDatabaseUrl,
  workerEmailOf,
} from "./preview-cache-receiver.test-utils";

const own = previewTarget();
const ownOrigin = originOf(own);
const ownUrl = `${ownOrigin}${cacheInvalidationPath}`;
const ownWorker = workerEmailOf(own);
const ownGeneration = generationOf(own);

/** Another PR built from the same head commit, with its own deployment. */
const sibling = previewTarget({
  prNumber: 1879,
  headRef: "feat/1879-sibling",
  deploymentId: "dpl_SyntheticSibling1879",
});
/** The PR's previous commit and deployment. */
const stale = previewTarget({
  commitSha: "b".repeat(40),
  deploymentId: "dpl_SyntheticStale1878",
});

const signer = await makeGoogleSigner();
const ownToken = await signer.sign({ email: ownWorker, audience: ownOrigin });

const payload = {
  tags: ["workspace-availability-tables", "workspace-cdn:img:hero/main"],
  paths: ["/en-US/faq", "/cs-CZ"],
};

const invalidation = (
  options: {
    readonly url?: string;
    readonly method?: string;
    readonly token?: string | null;
    readonly generation?: string | null;
    readonly contentType?: string | null;
    readonly body?: string;
    readonly headers?: Record<string, string>;
  } = {}
) => {
  const headers = new Headers(options.headers);
  const token = options.token === undefined ? ownToken : options.token;
  if (token !== null) headers.set("authorization", `Bearer ${token}`);
  const generation =
    options.generation === undefined ? ownGeneration : options.generation;
  if (generation !== null) headers.set(previewGenerationHeader, generation);
  const contentType =
    options.contentType === undefined
      ? "application/json"
      : options.contentType;
  if (contentType !== null) headers.set("content-type", contentType);
  const method = options.method ?? "POST";
  return new Request(options.url ?? ownUrl, {
    method,
    headers,
    body:
      method === "GET" || method === "HEAD"
        ? null
        : (options.body ?? JSON.stringify(payload)),
  });
};

const receiverFor = (
  input = receiverInput(own),
  expiry = recordingExpiry(),
  googleIdentityKeys: GoogleIdentityKeySet = signer.keys
) => ({
  calls: expiry.calls,
  receive: previewCacheReceiver(input, {
    googleIdentityKeys,
    expireTag: expiry.expireTag,
    expirePath: expiry.expirePath,
  }),
});

/** Builds a receiver from arguments its signature would reject. */
const untypedReceiver = (
  ...args: unknown[]
): ReturnType<typeof previewCacheReceiver> =>
  Reflect.apply(previewCacheReceiver, undefined, args);

const answer = async (
  receive: (request: Request) => Effect.Effect<Response>,
  request: Request
) => {
  const response = await Effect.runPromise(receive(request));
  return {
    status: response.status,
    cacheControl: response.headers.get("cache-control"),
    body: await response.text(),
  };
};

const refused = (status: number) => ({
  status,
  cacheControl: "private, no-store",
  body: "",
});

describe("previewCacheReceiver", () => {
  test("expires exactly the requested tags, then paths, for the PR's worker", async () => {
    const { receive, calls } = receiverFor();
    expect(await answer(receive, invalidation())).toEqual(refused(204));
    expect(calls).toEqual([
      "tag:workspace-availability-tables",
      "tag:workspace-cdn:img:hero/main",
      "path:/en-US/faq",
      "path:/cs-CZ",
    ]);
  });

  test("accepts tags alone, paths alone and a UTF-8 JSON charset", async () => {
    const { receive, calls } = receiverFor();
    const tagsOnly = invalidation({
      body: JSON.stringify({ tags: ["workspace-calendar-discounts"] }),
      contentType: "application/json; charset=UTF-8",
    });
    const pathsOnly = invalidation({
      body: JSON.stringify({ paths: ["/"] }),
    });
    expect((await answer(receive, tagsOnly)).status).toBe(204);
    expect((await answer(receive, pathsOnly)).status).toBe(204);
    expect(calls).toEqual(["tag:workspace-calendar-discounts", "path:/"]);
  });

  test("rejects requests without a valid token for exactly the PR's worker", async () => {
    // A push keeps the PR's worker account; the generation rejects the stale
    // commit's worker instead.
    expect(workerEmailOf(stale)).toBe(ownWorker);
    const { receive, calls } = receiverFor();
    const foreign = await makeGoogleSigner();
    const cases: [string, Request, number][] = [
      ["no token", invalidation({ token: null }), 401],
      [
        "malformed token",
        invalidation({
          headers: { authorization: "Bearer not-a-token" },
          token: null,
        }),
        401,
      ],
      [
        "another key",
        invalidation({
          token: await foreign.sign({ email: ownWorker, audience: ownOrigin }),
        }),
        401,
      ],
      [
        "another issuer",
        invalidation({
          token: await signer.sign({
            email: ownWorker,
            audience: ownOrigin,
            issuer: "https://issuer.invalid",
          }),
        }),
        401,
      ],
      [
        "the sibling's audience",
        invalidation({
          token: await signer.sign({
            email: ownWorker,
            audience: originOf(sibling),
          }),
        }),
        401,
      ],
      [
        "an audience list",
        invalidation({
          token: await signer.sign({
            email: ownWorker,
            audience: [ownOrigin, originOf(sibling)],
          }),
        }),
        401,
      ],
      [
        "the callback URL as audience",
        invalidation({
          token: await signer.sign({ email: ownWorker, audience: ownUrl }),
        }),
        401,
      ],
      [
        "an unverified email",
        invalidation({
          token: await signer.sign({
            email: ownWorker,
            audience: ownOrigin,
            emailVerified: false,
          }),
        }),
        401,
      ],
      [
        "an expired token",
        invalidation({
          token: await signer.sign({
            email: ownWorker,
            audience: ownOrigin,
            expiresAt: Math.floor(Date.now() / 1000) - 300,
          }),
        }),
        401,
      ],
      [
        "another account",
        invalidation({
          token: await signer.sign({
            email: testEmailAddress("cache-invoker"),
            audience: ownOrigin,
          }),
        }),
        403,
      ],
      [
        "the sibling's worker",
        invalidation({
          token: await signer.sign({
            email: workerEmailOf(sibling),
            audience: ownOrigin,
          }),
        }),
        403,
      ],
    ];
    for (const [name, request, status] of cases) {
      expect({ name, ...(await answer(receive, request)) }).toEqual({
        name,
        ...refused(status),
      });
    }
    expect(calls).toEqual([]);
  });

  test("ignores transport, bypass and forwarding headers", async () => {
    const { receive, calls } = receiverFor();
    const spoofed = invalidation({
      token: null,
      headers: {
        "x-cloudtasks-queuename": "workspace-tasks-preview",
        "x-vercel-protection-bypass": "synthetic-bypass",
        "x-goog-authenticated-user-email": ownWorker,
      },
    });
    expect(await answer(receive, spoofed)).toEqual(refused(401));
    const forwarded = invalidation({
      url: `https://alias.invalid${cacheInvalidationPath}`,
      headers: {
        "x-forwarded-host": new URL(ownOrigin).host,
        host: new URL(ownOrigin).host,
      },
    });
    expect(await answer(receive, forwarded)).toEqual(refused(503));
    expect(calls).toEqual([]);
  });

  test("authenticates before reading the body", async () => {
    const { receive } = receiverFor();
    const request = invalidation({ token: null, body: "{not json" });
    expect(await answer(receive, request)).toEqual(refused(401));
    expect(request.bodyUsed).toBe(false);
  });

  test("accepts only the exact callback URL", async () => {
    const { receive, calls } = receiverFor();
    const urls = [
      `${ownUrl}?`,
      `${ownUrl}?tag=x`,
      `${ownUrl}#x`,
      `${ownUrl}/`,
      `${ownOrigin}/api/internal/cache-invalidation`,
      `${ownOrigin}${cacheInvalidationPath.toUpperCase()}`,
      `${originOf(sibling)}${cacheInvalidationPath}`,
      `http://${new URL(ownOrigin).host}${cacheInvalidationPath}`,
      `${ownOrigin}:8443${cacheInvalidationPath}`,
      `https://workspace-git-feat-1878-preview-cache.vercel.app${cacheInvalidationPath}`,
    ];
    for (const url of urls) {
      expect({
        url,
        ...(await answer(receive, invalidation({ url }))),
      }).toEqual({ url, ...refused(503) });
    }
    expect(calls).toEqual([]);
  });

  test("accepts only POST", async () => {
    const { receive, calls } = receiverFor();
    for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
      const response = await Effect.runPromise(
        receive(invalidation({ method }))
      );
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
    }
    expect(calls).toEqual([]);
  });

  test("answers a missing, stale, sibling or repeated generation with a retryable 503", async () => {
    const { receive, calls } = receiverFor();
    expect(generationOf(sibling)).not.toBe(ownGeneration);
    expect(generationOf(stale)).not.toBe(ownGeneration);
    const generations = [
      null,
      "",
      generationOf(stale),
      generationOf(sibling),
      `${ownGeneration}, ${ownGeneration}`,
      ownGeneration.toUpperCase(),
    ];
    for (const generation of generations) {
      expect(await answer(receive, invalidation({ generation }))).toEqual(
        refused(503)
      );
    }
    const repeated = new Headers({
      authorization: `Bearer ${ownToken}`,
      "content-type": "application/json",
    });
    repeated.append(previewGenerationHeader, ownGeneration);
    repeated.append(previewGenerationHeader, ownGeneration);
    const request = new Request(ownUrl, {
      method: "POST",
      headers: repeated,
      body: JSON.stringify(payload),
    });
    expect(await answer(receive, request)).toEqual(refused(503));
    expect(calls).toEqual([]);
  });

  test("requires a JSON content type", async () => {
    const { receive, calls } = receiverFor();
    for (const contentType of [
      null,
      "text/plain",
      "application/json; charset=iso-8859-1",
      "application/jsonl",
      "application/x-www-form-urlencoded",
    ]) {
      expect(await answer(receive, invalidation({ contentType }))).toEqual(
        refused(415)
      );
    }
    expect(calls).toEqual([]);
  });

  test("rejects an invalid payload without expiring anything", async () => {
    const { receive, calls } = receiverFor();
    const bodies = [
      "",
      "{not json",
      "null",
      "[]",
      "{}",
      JSON.stringify({ ...payload, purge: true }),
      JSON.stringify({ tags: ["workspace-unknown"] }),
      JSON.stringify({ tags: [] }),
      JSON.stringify({
        tags: [
          "workspace-availability-tables",
          "workspace-availability-tables",
        ],
      }),
      JSON.stringify({ paths: ["/faq?x=1"] }),
      JSON.stringify({ paths: ["//other.invalid/faq"] }),
      JSON.stringify({ paths: ["https://other.invalid/faq"] }),
      JSON.stringify({
        tags: ["workspace-availability-tables"],
        paths: ["faq"],
      }),
    ];
    for (const body of bodies) {
      expect({
        sent: body,
        ...(await answer(receive, invalidation({ body }))),
      }).toEqual({ sent: body, ...refused(400) });
    }
    expect(calls).toEqual([]);
  });

  test("answers a failed expiry with a retryable 503", async () => {
    const tagFailure = receiverFor(
      receiverInput(own),
      recordingExpiry({ tag: "workspace-cdn:img:hero/main" })
    );
    expect(await answer(tagFailure.receive, invalidation())).toEqual(
      refused(503)
    );
    expect(tagFailure.calls).toEqual(["tag:workspace-availability-tables"]);

    const pathFailure = receiverFor(
      receiverInput(own),
      recordingExpiry({ path: "/cs-CZ" })
    );
    expect(await answer(pathFailure.receive, invalidation())).toEqual(
      refused(503)
    );
    expect(pathFailure.calls).toEqual([
      "tag:workspace-availability-tables",
      "tag:workspace-cdn:img:hero/main",
      "path:/en-US/faq",
    ]);
  });

  test("binds nothing for a stale deployment, a sibling or another database", async () => {
    const staleRuntime = {
      ...receiverInput(own),
      env: frontendEnv(stale),
    };
    const staleApproval = {
      ...receiverInput(stale),
      env: frontendEnv(own),
    };
    const siblingRuntime = {
      ...receiverInput(sibling),
      env: frontendEnv(own),
    };
    const ownRuntimeSiblingDeployment = {
      ...receiverInput(own),
      deployment: receiverInput(sibling).deployment,
    };
    const otherDatabase = {
      ...receiverInput(own),
      databaseUrl: Redacted.make(otherDatabaseUrl),
    };
    for (const input of [
      staleRuntime,
      staleApproval,
      siblingRuntime,
      ownRuntimeSiblingDeployment,
      otherDatabase,
    ]) {
      const { receive, calls } = receiverFor(input);
      expect(await answer(receive, invalidation())).toEqual(refused(503));
      expect(calls).toEqual([]);
    }
  });

  test("keeps a same-head sibling's receiver to its own worker and generation", async () => {
    expect(sibling.commitSha).toBe(own.commitSha);
    expect(workerEmailOf(sibling)).not.toBe(ownWorker);
    const { receive, calls } = receiverFor(receiverInput(sibling));
    const siblingOrigin = originOf(sibling);
    const siblingUrl = `${siblingOrigin}${cacheInvalidationPath}`;
    const siblingToken = await signer.sign({
      email: workerEmailOf(sibling),
      audience: siblingOrigin,
    });

    expect(
      await answer(
        receive,
        invalidation({
          url: siblingUrl,
          generation: ownGeneration,
          token: siblingToken,
        })
      )
    ).toEqual(refused(503));
    expect(
      await answer(
        receive,
        invalidation({
          url: siblingUrl,
          generation: generationOf(sibling),
          token: await signer.sign({
            email: ownWorker,
            audience: siblingOrigin,
          }),
        })
      )
    ).toEqual(refused(403));
    expect(await answer(receive, invalidation())).toEqual(refused(503));
    expect(calls).toEqual([]);

    expect(
      await answer(
        receive,
        invalidation({
          url: siblingUrl,
          generation: generationOf(sibling),
          token: siblingToken,
        })
      )
    ).toEqual(refused(204));
    expect(calls).toHaveLength(4);
  });

  test("fails closed without injected keys and never fetches Google's", async () => {
    const fetchSpy = spyOn(globalThis, "fetch");
    try {
      const { expireTag, expirePath, calls } = recordingExpiry();
      const receivers = [
        ...[undefined, null, {}].map((googleIdentityKeys) =>
          untypedReceiver(receiverInput(own), {
            googleIdentityKeys,
            expireTag,
            expirePath,
          })
        ),
        untypedReceiver(receiverInput(own), { expireTag, expirePath }),
      ];
      for (const receive of receivers) {
        expect(await answer(receive, invalidation())).toEqual(refused(503));
      }
      expect(calls).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("fails closed for missing expiry functions and malformed input", async () => {
    const { expireTag, expirePath, calls } = recordingExpiry();
    const googleIdentityKeys = signer.keys;
    const throwing = Object.defineProperty({}, "googleIdentityKeys", {
      get: () => {
        throw new Error("synthetic dependency failure");
      },
    });
    const receivers = [
      untypedReceiver(receiverInput(own), { googleIdentityKeys, expirePath }),
      untypedReceiver(receiverInput(own), { googleIdentityKeys, expireTag }),
      untypedReceiver(receiverInput(own), throwing),
      untypedReceiver(
        { ...receiverInput(own), databaseUrl: syntheticDatabaseUrl },
        { googleIdentityKeys, expireTag, expirePath }
      ),
      untypedReceiver(null, { googleIdentityKeys, expireTag, expirePath }),
      untypedReceiver(receiverInput(own)),
    ];
    for (const receive of receivers) {
      expect(await answer(receive, invalidation())).toEqual(refused(503));
    }
    expect(calls).toEqual([]);
  });

  test("binds its dependencies once", async () => {
    const expiry = recordingExpiry();
    let reads = 0;
    const dependencies = {
      get googleIdentityKeys() {
        reads += 1;
        return signer.keys;
      },
      expireTag: expiry.expireTag,
      expirePath: expiry.expirePath,
    };
    const receive = previewCacheReceiver(receiverInput(own), dependencies);
    expect((await answer(receive, invalidation())).status).toBe(204);
    expect((await answer(receive, invalidation())).status).toBe(204);
    expect(reads).toBe(1);
  });

  test("logs nothing, whatever the outcome", async () => {
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const spies = methods.map((method) =>
      spyOn(console, method).mockImplementation(() => undefined)
    );
    try {
      const { receive } = receiverFor(
        receiverInput(own),
        recordingExpiry({ tag: "workspace-availability-tables" })
      );
      for (const request of [
        invalidation(),
        invalidation({ token: null }),
        invalidation({ body: "{not json" }),
        invalidation({ generation: generationOf(stale) }),
      ]) {
        await answer(receive, request);
      }
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
