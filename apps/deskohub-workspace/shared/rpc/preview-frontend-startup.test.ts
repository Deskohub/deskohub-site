import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { cacheInvalidationPath } from "@deskohub/workspace-cloud-run/preview-cache-callback";
import type { PreviewStartupInput } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import {
  previewGenerationHeader,
  previewProbePath,
  previewRpcPath,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { PreviewProbeFailure } from "@deskohub/workspace-cloud-run/preview-probe-exchange";
import { BackendUnavailable } from "@deskohub/workspace-rpc";
import { Effect, Redacted } from "effect";
import {
  frontendEnv,
  generationOf,
  makeGoogleSigner,
  originOf,
  otherDatabaseUrl,
  previewTarget,
  recordingExpiry,
  syntheticDatabaseUrl,
  workerEmailOf,
} from "./preview-cache-receiver.test-utils";
import {
  type PreviewFrontendStartupDependencies,
  previewFrontendStartup,
} from "./preview-frontend-startup";
import {
  apiCallerOf,
  bindingFor,
  servePreviewApi,
  unsubscribeThrough,
} from "./preview-frontend-startup.test-utils";

const own = previewTarget();
const ownOrigin = originOf(own);
const ownProbeUrl = `${ownOrigin}${previewProbePath}`;
const ownCallbackUrl = `${ownOrigin}${cacheInvalidationPath}`;

/** Another PR built from the same head commit, with its own deployment. */
const sibling = previewTarget({
  prNumber: 1879,
  headRef: "feat/1879-sibling",
  deploymentId: "dpl_SyntheticSibling1879",
});
/** The PR's previous push, with its own commit and deployment. */
const stale = previewTarget({
  commitSha: "b".repeat(40),
  deploymentId: "dpl_SyntheticStale1878",
});

const signer = await makeGoogleSigner();
const workerToken = await signer.sign({
  email: workerEmailOf(own),
  audience: ownOrigin,
});

const servers: { dispose: () => Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
});

const serve = (expected = own) => {
  const server = servePreviewApi(expected);
  servers.push(server);
  return server;
};

const inputFor = (
  overrides: Partial<PreviewStartupInput> = {}
): PreviewStartupInput => ({
  binding: bindingFor(own),
  env: frontendEnv(own),
  databaseUrl: Redacted.make(syntheticDatabaseUrl),
  ...overrides,
});

const dependenciesFor = (
  send: PreviewFrontendStartupDependencies["send"],
  expiry = recordingExpiry()
): PreviewFrontendStartupDependencies => ({
  send,
  googleIdentityKeys: signer.keys,
  expireTag: expiry.expireTag,
  expirePath: expiry.expirePath,
});

/** Starts up from arguments its signature would reject. */
const untypedStartup = (
  ...args: unknown[]
): ReturnType<typeof previewFrontendStartup> =>
  Reflect.apply(previewFrontendStartup, undefined, args);

const started = (
  input = inputFor(),
  dependencies = dependenciesFor(serve().send)
) => {
  const startup = previewFrontendStartup(input, dependencies);
  if (!startup) throw new Error("expected the startup to verify");
  return startup;
};

const probeAnswer = async (
  probe: (request: Request) => Promise<Response>,
  url = ownProbeUrl
) => {
  const response = await probe(new Request(url));
  const text = await response.text();
  return { status: response.status, body: text && JSON.parse(text) };
};

const runTarget = (startup: ReturnType<typeof started>) =>
  Effect.runPromise(Effect.result(startup.rpcTarget));

const callback = (token = workerToken) =>
  new Request(ownCallbackUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      [previewGenerationHeader]: generationOf(own),
    },
    body: JSON.stringify({ tags: ["workspace-availability-tables"] }),
  });

const receiveStatus = async (
  startup: ReturnType<typeof started>,
  request = callback()
) => (await Effect.runPromise(startup.receive(request))).status;

describe("previewFrontendStartup", () => {
  test("binds the probe, the RPC target and the cache receiver from the supplied binding", async () => {
    const fetchSpy = spyOn(globalThis, "fetch");
    try {
      const api = serve();
      const expiry = recordingExpiry();
      const startup = started(inputFor(), dependenciesFor(api.send, expiry));

      expect(Object.isFrozen(startup)).toBe(true);
      expect(Object.keys(startup).sort()).toEqual([
        "probe",
        "receive",
        "rpcTarget",
      ]);
      expect(api.requests).toEqual([]);

      const probe = await probeAnswer(startup.probe);
      expect(probe.status).toBe(200);
      expect(probe.body.generation).toBe(generationOf(own));
      expect(probe.body.commitSha).toBe(own.commitSha);

      const target = await Effect.runPromise(startup.rpcTarget);
      const allowed = apiCallerOf(own);
      expect(target).toMatchObject({
        invoker: allowed.invoker,
        audience: allowed.audience,
        url: allowed.origin,
        path: previewRpcPath,
        requestHeaders: { [previewGenerationHeader]: generationOf(own) },
      });
      expect(
        await unsubscribeThrough(target, api.api.handler, "synthetic-own")
      ).toBe("withdrawn");
      expect(api.unsubscribed).toEqual(["synthetic-own"]);
      expect(api.requests.map(({ url }) => url)).toEqual([
        `${allowed.origin}${previewProbePath}`,
        `${allowed.origin}${previewProbePath}`,
      ]);

      expect(await receiveStatus(startup)).toBe(204);
      expect(expiry.calls).toEqual(["tag:workspace-availability-tables"]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("rejects a callback the receiver's own checks refuse", async () => {
    const otherSigner = await makeGoogleSigner();
    const forged = await otherSigner.sign({
      email: workerEmailOf(own),
      audience: ownOrigin,
    });
    expect(await receiveStatus(started(), callback(forged))).toBe(401);
  });

  test("refuses an invalid, unreadable or missing binding without sending", () => {
    const valid = bindingFor(own);
    const text = new TextDecoder().decode(valid);
    const encode = (value: string) => new TextEncoder().encode(value);
    const bindings: unknown[] = [
      undefined,
      null,
      new Uint8Array(),
      encode("not json"),
      encode(` ${text}`),
      encode(JSON.stringify(JSON.parse(text), null, 2)),
      Uint8Array.of(0xef, 0xbb, 0xbf, ...valid),
      Uint8Array.of(...valid, 0xff),
      new Uint8Array(4097).fill(0x20),
      valid.buffer,
      [...valid],
      text,
      {
        expected: own,
        deployment: { id: own.deploymentId, origin: ownOrigin },
      },
    ];
    for (const binding of bindings) {
      const api = serve();
      const input = { ...inputFor(), binding };
      expect(untypedStartup(input, dependenciesFor(api.send))).toBeUndefined();
      expect(api.requests).toEqual([]);
    }
  });

  test("refuses a deployment URL or database the local runtime does not match", () => {
    const api = serve();
    const otherOrigin = "https://workspace-elsewhere.vercel.app";
    const refused: unknown[] = [
      inputFor({ binding: bindingFor(own, otherOrigin) }),
      inputFor({ env: { ...frontendEnv(own), VERCEL_URL: undefined } }),
      inputFor({
        env: {
          ...frontendEnv(own),
          VERCEL_URL: "workspace-elsewhere.vercel.app",
        },
      }),
      inputFor({ env: { ...frontendEnv(own), VERCEL_ENV: "production" } }),
      inputFor({ databaseUrl: Redacted.make(otherDatabaseUrl) }),
      { ...inputFor(), databaseUrl: syntheticDatabaseUrl },
      { ...inputFor(), databaseUrl: undefined },
      { ...inputFor(), env: undefined },
      { binding: bindingFor(own) },
      undefined,
      null,
    ];
    for (const input of refused) {
      expect(untypedStartup(input, dependenciesFor(api.send))).toBeUndefined();
    }
    expect(api.requests).toEqual([]);
  });

  test("never pairs a sibling PR's binding with this runtime on the same head", () => {
    const api = serve();
    const pairs = [
      { binding: bindingFor(sibling), env: frontendEnv(own) },
      { binding: bindingFor(own), env: frontendEnv(sibling) },
    ];
    for (const { binding, env } of pairs) {
      expect(
        previewFrontendStartup(
          inputFor({ binding, env }),
          dependenciesFor(api.send)
        )
      ).toBeUndefined();
    }
    expect(api.requests).toEqual([]);
  });

  test("refuses a binding from another push of the same PR", () => {
    const api = serve();
    const pairs = [
      { binding: bindingFor(stale), env: frontendEnv(own) },
      { binding: bindingFor(own), env: frontendEnv(stale) },
    ];
    for (const { binding, env } of pairs) {
      expect(
        previewFrontendStartup(
          inputFor({ binding, env }),
          dependenciesFor(api.send)
        )
      ).toBeUndefined();
    }
    expect(api.requests).toEqual([]);
  });

  test("cannot fill in missing controller, host or transport inputs from the prototype", () => {
    const api = serve();
    for (const key of ["binding", "env", "databaseUrl"] as const) {
      const { [key]: value, ...other } = inputFor();
      Object.setPrototypeOf(other, { [key]: value });
      expect(untypedStartup(other, dependenciesFor(api.send))).toBeUndefined();
    }
    for (const key of [
      "send",
      "googleIdentityKeys",
      "expireTag",
      "expirePath",
    ] as const) {
      const { [key]: value, ...other } = dependenciesFor(api.send);
      Object.setPrototypeOf(other, { [key]: value });
      expect(untypedStartup(inputFor(), other)).toBeUndefined();
    }
    expect(api.requests).toEqual([]);
  });

  test("refuses missing dependencies instead of falling back", () => {
    const api = serve();
    const complete = dependenciesFor(api.send);
    for (const name of [
      "send",
      "googleIdentityKeys",
      "expireTag",
      "expirePath",
    ] as const) {
      const { [name]: _, ...missing } = complete;
      expect(untypedStartup(inputFor(), missing)).toBeUndefined();
      expect(
        untypedStartup(inputFor(), { ...complete, [name]: "not a function" })
      ).toBeUndefined();
    }
    expect(untypedStartup(inputFor())).toBeUndefined();
    expect(untypedStartup(inputFor(), null)).toBeUndefined();
    expect(api.requests).toEqual([]);
  });

  test("keeps its startup snapshot when the inputs change later", async () => {
    const api = serve();
    const binding = bindingFor(own);
    const env = frontendEnv(own);
    const dependencies = dependenciesFor(api.send);
    const startup = started(inputFor({ binding, env }), dependencies);

    binding.fill(0x20);
    env.VERCEL_URL = "workspace-elsewhere.vercel.app";
    delete env.VERCEL_DEPLOYMENT_ID;
    const elsewhere = serve(sibling);
    Object.assign(dependencies, { send: elsewhere.send });

    expect((await probeAnswer(startup.probe)).status).toBe(200);
    expect((await runTarget(startup))._tag).toBe("Success");
    expect(await receiveStatus(startup)).toBe(204);
    expect(api.requests).toHaveLength(2);
    expect(elsewhere.requests).toEqual([]);
  });

  test("reads each local value once, so a drifting getter cannot pass startup and change later", async () => {
    const api = serve();
    const values = [
      "workspace-syntheticreceiver1878.vercel.app",
      "workspace-elsewhere.vercel.app",
    ];
    const reads = { url: 0, send: 0 };
    const drifting = (order: readonly string[]) => {
      let read = 0;
      const env = { ...frontendEnv(own) };
      Object.defineProperty(env, "VERCEL_URL", {
        enumerable: true,
        get: () => {
          reads.url += 1;
          return order[Math.min(read++, order.length - 1)];
        },
      });
      return env;
    };
    const elsewhere = serve(sibling);
    const sends = [api.send, elsewhere.send] as const;
    const dependencies = {
      ...dependenciesFor(api.send),
      get send() {
        return reads.send++ === 0 ? sends[0] : sends[1];
      },
    };

    const startup = previewFrontendStartup(
      inputFor({ env: drifting(values) }),
      dependencies
    );
    expect(startup).toBeDefined();
    expect(reads).toEqual({ url: 1, send: 1 });
    if (!startup) return;
    expect((await probeAnswer(startup.probe)).status).toBe(200);
    expect((await runTarget(startup))._tag).toBe("Success");
    expect(await receiveStatus(startup)).toBe(204);
    expect(reads).toEqual({ url: 1, send: 1 });
    expect(elsewhere.requests).toEqual([]);

    expect(
      previewFrontendStartup(
        inputFor({ env: drifting([...values].reverse()) }),
        dependenciesFor(api.send)
      )
    ).toBeUndefined();
  });

  test("asks the API afresh on every RPC target run and never reuses a success", async () => {
    const api = serve();
    const failing = { next: false };
    const send: PreviewFrontendStartupDependencies["send"] = (request) =>
      failing.next
        ? Promise.resolve(new Response(null, { status: 503 }))
        : api.send(request);
    const startup = started(inputFor(), dependenciesFor(send));

    expect((await runTarget(startup))._tag).toBe("Success");
    failing.next = true;
    const second = await runTarget(startup);
    expect(second._tag).toBe("Failure");
    expect(second._tag === "Failure" && second.failure).toEqual(
      new PreviewProbeFailure({ reason: "protocol" })
    );
    expect((await probeAnswer(startup.probe)).status).toBe(503);
    failing.next = false;
    expect((await runTarget(startup))._tag).toBe("Success");
    expect(api.requests).toHaveLength(2);
  });

  test("a target prepared from the startup is refused by a sibling PR's API", async () => {
    const ownApi = serve();
    const siblingApi = serve(sibling);
    const startup = started(inputFor(), dependenciesFor(ownApi.send));
    const target = await Effect.runPromise(startup.rpcTarget);
    expect(
      await unsubscribeThrough(target, siblingApi.api.handler, "synthetic")
    ).toEqual(new BackendUnavailable({ reason: "http-status", status: 503 }));
    expect(ownApi.unsubscribed).toEqual([]);
    expect(siblingApi.unsubscribed).toEqual([]);
  });
});
