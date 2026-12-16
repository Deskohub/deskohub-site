import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { previewFrontendRoute } from "./preview-frontend-route";
import {
  backendRevisionHeader,
  cloudRunRevisionHeader,
  previewDatabaseEndpoint,
  previewGenerationHeader,
  previewProbePath,
} from "./preview-generation";
import {
  exchangePreviewFrontendProbe,
  type PreviewProbeRequest,
} from "./preview-probe-exchange";
import { previewProbeTarget } from "./preview-probe-target";
import {
  type PreviewProofTarget,
  previewProofIdentity,
} from "./preview-proof-target";

// Synthetic Neon URL: no real endpoint or credential.
const databaseUrl =
  "postgresql://synthetic:synthetic-secret@ep-synthetic-frontend-000001.eu-central-1.aws.neon.tech/neondb";
const databaseEndpoint = previewDatabaseEndpoint(databaseUrl);
if (!databaseEndpoint) throw new Error("Invalid synthetic endpoint");

const deploymentOrigin = "https://workspace-synthetic.vercel.app";
const probeUrl = `${deploymentOrigin}${previewProbePath}`;

const target = (
  overrides: Partial<PreviewProofTarget> = {}
): PreviewProofTarget => ({
  prNumber: 1878,
  headRef: "feat/1878-frontend-route",
  commitSha: "a".repeat(40),
  deploymentId: "dpl_Synthetic1878",
  neonBranchId: "br-synthetic-frontend-1878",
  databaseEndpoint,
  ...overrides,
});

const envFor = (expected = target()): Record<string, string | undefined> => ({
  VERCEL_ENV: "preview",
  VERCEL_GIT_PROVIDER: "github",
  VERCEL_GIT_REPO_ID: "1015951989",
  VERCEL_GIT_COMMIT_REF: expected.headRef,
  VERCEL_GIT_COMMIT_SHA: expected.commitSha,
  VERCEL_DEPLOYMENT_ID: expected.deploymentId,
  VERCEL_URL: "workspace-synthetic.vercel.app",
});

const inputFor = (expected = target()) => ({
  expected,
  env: envFor(expected),
  deploymentOrigin,
  databaseUrl: Redacted.make(databaseUrl),
});

const declaredBody = (expected = target()) => {
  const identity = previewProofIdentity(expected);
  if (!identity) throw new Error("synthetic target must have an identity");
  const workerTag = identity.desired.version.revision_tag;
  return {
    commitSha: expected.commitSha,
    generation: identity.generation,
    cloudRunRevision: `${identity.desired.resources.services.api}-${workerTag}`,
    workerTag,
  };
};

/** What the PR's tagged API answers, derived here without the verifier. */
const apiResponse = (
  expected = target(),
  headers: Record<string, string> = {}
) => {
  const body = declaredBody(expected);
  return new Response(JSON.stringify(body), {
    headers: {
      "content-type": "application/json",
      [backendRevisionHeader]: body.commitSha,
      [cloudRunRevisionHeader]: body.cloudRunRevision,
      [previewGenerationHeader]: body.generation,
      ...headers,
    },
  });
};

const recording = (
  reply: (request: PreviewProbeRequest) => Promise<Response> | Response = () =>
    apiResponse()
) => {
  const requests: PreviewProbeRequest[] = [];
  const send = async (request: PreviewProbeRequest) => {
    requests.push(request);
    return reply(request);
  };
  return { requests, send };
};

const browserRequest = (url = probeUrl, init: RequestInit = {}) =>
  new Request(url, init);

const headerRecord = (response: Response) =>
  Object.fromEntries([...response.headers]);

const expectUnavailable = async (response: Response) => {
  expect(response.status).toBe(503);
  expect(headerRecord(response)).toEqual({
    "cache-control": "private, no-store",
  });
  expect(await response.text()).toBe("");
};

const expectProof = async (response: Response, expected = target()) => {
  const body = declaredBody(expected);
  const text = JSON.stringify(body);
  expect(response.status).toBe(200);
  expect(headerRecord(response)).toEqual({
    "cache-control": "private, no-store",
    "content-length": String(new TextEncoder().encode(text).byteLength),
    "content-type": "application/json",
    [backendRevisionHeader]: body.commitSha,
    [cloudRunRevisionHeader]: body.cloudRunRevision,
    [previewGenerationHeader]: body.generation,
  });
  expect(await response.text()).toBe(text);
};

describe("previewFrontendRoute", () => {
  test("relays the verified proof from one hint-free exchange with the tagged API", async () => {
    const { requests, send } = recording();
    const handler = previewFrontendRoute(inputFor(), send);

    await expectProof(await handler(browserRequest()));

    const approved = previewProbeTarget(inputFor());
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request?.invoker).toBe(approved?.invoker);
    expect(request?.audience).toBe(approved?.audience);
    expect(request?.url).toBe(approved?.url);
    expect(new Headers(request?.init.headers)).toEqual(
      new Headers({
        accept: "application/json",
        [previewGenerationHeader]: declaredBody().generation,
      })
    );
    expect(request?.init.credentials).toBe("omit");
  });

  test("answers exactly what exchangePreviewFrontendProbe accepts", async () => {
    const handler = previewFrontendRoute(inputFor(), recording().send);
    const proof = await Effect.runPromise(
      exchangePreviewFrontendProbe(
        { expected: target(), deploymentOrigin },
        (url, init) => handler(new Request(url, init))
      )
    );
    expect(proof).toEqual(declaredBody());
  });

  test("runs a fresh exchange for every request", async () => {
    let healthy = true;
    const { requests, send } = recording(() =>
      healthy ? apiResponse() : new Response(null, { status: 500 })
    );
    const handler = previewFrontendRoute(inputFor(), send);
    await expectProof(await handler(browserRequest()));
    healthy = false;
    await expectUnavailable(await handler(browserRequest()));
    expect(requests).toHaveLength(2);
  });

  test("ignores browser headers and credentials", async () => {
    const { requests, send } = recording();
    const handler = previewFrontendRoute(inputFor(), send);
    const response = await handler(
      browserRequest(probeUrl, {
        headers: {
          authorization: "Bearer synthetic-browser-token",
          cookie: "session=synthetic-cookie",
          host: "attacker.vercel.app",
          "x-forwarded-host": "attacker.vercel.app",
          "x-forwarded-proto": "http",
          [previewGenerationHeader]: "0".repeat(64),
          [backendRevisionHeader]: "b".repeat(40),
          "x-vercel-deployment-url": "attacker.vercel.app",
        },
      })
    );
    await expectProof(response);
    const sent = JSON.stringify(requests);
    for (const hint of [
      "synthetic-browser-token",
      "synthetic-cookie",
      "attacker",
      "0".repeat(64),
      "b".repeat(40),
    ]) {
      expect(sent).not.toContain(hint);
    }
    expect(requests[0]?.url).toBe(previewProbeTarget(inputFor())?.url);
  });

  test("refuses other methods, origins, paths and queries without sending", async () => {
    const { requests, send } = recording();
    const handler = previewFrontendRoute(inputFor(), send);
    const refused = [
      browserRequest(probeUrl, { method: "HEAD" }),
      browserRequest(probeUrl, { method: "POST", body: "{}" }),
      browserRequest(probeUrl, { method: "OPTIONS" }),
      browserRequest(`${probeUrl}?generation=${"0".repeat(64)}`),
      browserRequest(`${probeUrl}?`),
      browserRequest(`${probeUrl}/`),
      browserRequest(`${deploymentOrigin}/`),
      browserRequest(`${deploymentOrigin}${previewProbePath}x`),
      browserRequest(`https://other.vercel.app${previewProbePath}`),
      browserRequest(
        `http://workspace-synthetic.vercel.app${previewProbePath}`
      ),
      browserRequest(
        `https://workspace-synthetic.vercel.app:8443${previewProbePath}`
      ),
      browserRequest(`http://localhost${previewProbePath}`),
    ];
    for (const request of refused) {
      await expectUnavailable(await handler(request));
    }
    for (const request of [
      undefined,
      null,
      {},
      { method: "GET", url: probeUrl },
    ]) {
      await expectUnavailable(
        await Reflect.apply(handler, undefined, [request])
      );
    }
    expect(requests).toHaveLength(0);
  });

  test("refuses malformed or unverified inputs without sending", async () => {
    const base = inputFor();
    const inputs: unknown[] = [
      undefined,
      null,
      {},
      { ...base, expected: undefined },
      { ...base, expected: target({ commitSha: "not-a-sha" }) },
      { ...base, expected: target({ headRef: "main" }) },
      { ...base, env: undefined },
      { ...base, env: {} },
      { ...base, env: { ...envFor(), VERCEL_ENV: "production" } },
      { ...base, env: { ...envFor(), VERCEL_GIT_COMMIT_SHA: "b".repeat(40) } },
      { ...base, env: { ...envFor(), VERCEL_DEPLOYMENT_ID: "dpl_Other" } },
      { ...base, env: { ...envFor(), VERCEL_URL: "other.vercel.app" } },
      { ...base, env: Object.assign(Object.create(envFor()), {}) },
      { ...base, deploymentOrigin: 42 },
      { ...base, deploymentOrigin: `${deploymentOrigin}/` },
      { ...base, deploymentOrigin: "https://synthetic.example" },
      { ...base, databaseUrl },
      {
        ...base,
        databaseUrl: Redacted.make(
          "postgresql://ep-other-000002.eu-central-1.aws.neon.tech/neondb"
        ),
      },
      {
        ...base,
        get expected(): PreviewProofTarget {
          throw new Error("hostile getter");
        },
      },
    ];
    for (const input of inputs) {
      const { requests, send } = recording();
      const handler: ReturnType<typeof previewFrontendRoute> = Reflect.apply(
        previewFrontendRoute,
        undefined,
        [input, send]
      );
      await expectUnavailable(await handler(browserRequest()));
      expect(requests).toHaveLength(0);
    }
    for (const send of [undefined, null, "fetch"]) {
      const handler: ReturnType<typeof previewFrontendRoute> = Reflect.apply(
        previewFrontendRoute,
        undefined,
        [inputFor(), send]
      );
      await expectUnavailable(await handler(browserRequest()));
    }
  });

  test("refuses a sibling PR at the same head and any drifted proof", async () => {
    for (const other of [
      target({ prNumber: 1879 }),
      target({ headRef: "feat/1878-sibling" }),
      target({ deploymentId: "dpl_Drifted1878" }),
      target({ neonBranchId: "br-synthetic-drifted" }),
    ]) {
      const { requests, send } = recording(() => apiResponse(other));
      const handler = previewFrontendRoute(inputFor(), send);
      await expectUnavailable(await handler(browserRequest()));
      expect(requests).toHaveLength(1);
    }
  });

  test("answers transport failures and invalid replies with an empty 503", async () => {
    const replies: Array<() => Promise<Response> | Response> = [
      () => {
        throw new Error(`transport failed for ${databaseUrl}`);
      },
      () => Promise.reject(new Error("synthetic-secret")),
      () => new Response("synthetic-secret", { status: 500 }),
      () => apiResponse(target(), { "content-type": "text/plain" }),
      () =>
        apiResponse(target(), { [previewGenerationHeader]: "0".repeat(64) }),
      () =>
        new Response(
          JSON.stringify({ ...declaredBody(), extra: "synthetic-secret" }),
          { headers: headerRecord(apiResponse()) }
        ),
      () => Response.redirect("https://other.vercel.app/", 302),
    ];
    for (const reply of replies) {
      const handler = previewFrontendRoute(inputFor(), async () => reply());
      await expectUnavailable(await handler(browserRequest()));
    }
  });

  test("answers an aborted browser request with an empty 503", async () => {
    const controller = new AbortController();
    const handler = previewFrontendRoute(
      inputFor(),
      () => new Promise<Response>(() => undefined)
    );
    const pending = handler(
      browserRequest(probeUrl, { signal: controller.signal })
    );
    controller.abort();
    await expectUnavailable(await pending);
  });

  test("relays no binding, credential or env value beyond the proof", async () => {
    const handler = previewFrontendRoute(inputFor(), recording().send);
    const response = await handler(browserRequest());
    const text = [...[...response.headers].flat(), await response.text()].join(
      "\n"
    );
    for (const secret of [
      databaseUrl,
      "synthetic-secret",
      target().databaseEndpoint,
      target().deploymentId,
      target().neonBranchId,
      target().headRef,
      deploymentOrigin,
      previewProbeTarget(inputFor())?.invoker ?? "",
      previewProbeTarget(inputFor())?.url ?? "",
    ]) {
      expect(secret).not.toBe("");
      expect(text).not.toContain(secret);
    }
  });

  test("keeps the binding it was built with when the input later changes", async () => {
    const input = inputFor();
    const { requests, send } = recording(() => {
      Object.assign(input.expected, { prNumber: 1879 });
      return apiResponse();
    });
    const handler = previewFrontendRoute(input, send);
    Object.assign(input.expected, { headRef: "feat/1878-sibling" });
    Object.assign(input.env, {
      VERCEL_GIT_COMMIT_REF: "feat/1878-sibling",
      VERCEL_URL: "other.vercel.app",
    });
    input.deploymentOrigin = "https://other.vercel.app";
    input.databaseUrl = Redacted.make("postgresql://ep-other.neon.tech/db");

    await expectProof(await handler(browserRequest()));
    await expectProof(await handler(browserRequest()));
    await expectUnavailable(
      await handler(
        browserRequest(`https://other.vercel.app${previewProbePath}`)
      )
    );
    const approvedUrl = previewProbeTarget(inputFor())?.url;
    if (!approvedUrl) throw new Error("synthetic input must have a target");
    expect(requests.map(({ url }) => url)).toEqual([approvedUrl, approvedUrl]);
  });
});
