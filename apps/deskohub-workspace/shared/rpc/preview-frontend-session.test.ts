import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import {
  previewProbePath,
  previewRpcPath,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { CampaignUnsubscribeToken } from "@deskohub/workspace-rpc";
import { Effect, Exit } from "effect";
import { FetchHttpClient } from "effect/http";
import {
  captureWorkspaceLogs,
  failWorkspaceTelemetry,
} from "@/shared/testing/workspace-telemetry.test-utils";
import { identityInputFor } from "./preview-frontend-identity.test-utils";
import {
  type PreviewFrontendSession,
  previewFrontendSession,
} from "./preview-frontend-session";
import {
  frontendWorld,
  own,
  sibling,
  updated,
} from "./preview-frontend-session.test-utils";
import {
  apiCallerOf,
  previewCaller,
} from "./preview-frontend-startup.test-utils";
import { PreviewBackendUnavailable } from "./workspace-backend-preview.server";

const pending: ReturnType<typeof frontendWorld>[] = [];
const serve = (expected = own) => {
  const world = frontendWorld(expected);
  pending.push(world);
  return world;
};
const start = (world: ReturnType<typeof serve>) =>
  previewFrontendSession(world.input, world.dependencies);
const unsubscribe = (
  session: PreviewFrontendSession,
  token = "local-unsubscribe"
) =>
  session.withClient(previewCaller, (client) =>
    client.unsubscribeOneClick({ token: CampaignUnsubscribeToken.make(token) })
  );
const untrusted = spyOn(globalThis, "fetch").mockImplementation(
  Object.assign(
    async () => {
      throw new Error("ambient fetch");
    },
    { preconnect: () => {} }
  )
);
afterAll(() => {
  untrusted.mockRestore();
});
afterEach(async () => {
  await Promise.all(pending.splice(0).map((world) => world.dispose()));
  expect(untrusted).not.toHaveBeenCalled();
});
const run = <A, E>(effect: Effect.Effect<A, E, import("effect").Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect));
const refused = <E, A>(request: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const outcome = yield* Effect.flip(request);
    expect(outcome).toBeInstanceOf(PreviewBackendUnavailable);
  });
test("a broken ambient logger cannot prevent a probe or reauthorization", async () => {
  failWorkspaceTelemetry(new Error("synthetic observability failure"));
  const world = serve();
  const answer = world.provider.answer;
  try {
    await run(
      Effect.gen(function* () {
        const session = yield* start(world);
        const probe = () => Effect.promise(() => session.probe(world.probe()));
        expect((yield* probe()).status).toBe(200);
        world.provider.answer = async () => new Response(null, { status: 401 });
        expect((yield* probe()).status).toBe(503);
        world.provider.answer = answer;
        expect((yield* probe()).status).toBe(200);
        expect(world.issued()).toBe(2);
      })
    );
  } finally {
    captureWorkspaceLogs();
  }
});

test("accepting or rejecting a probe never flushes the process exporter", async () => {
  const { loggerProvider } = captureWorkspaceLogs();
  const flush = spyOn(loggerProvider, "forceFlush");
  const world = serve();
  try {
    await run(
      Effect.gen(function* () {
        const session = yield* start(world);
        expect(yield* unsubscribe(session)).toBe("withdrawn");
        world.provider.answer = async () => new Response(null, { status: 401 });
        yield* refused(unsubscribe(session));
      })
    );
    expect(flush).not.toHaveBeenCalled();
  } finally {
    flush.mockRestore();
  }
});

test("cancelling a probe stops waiting for a shared identity without sending a late request", async () => {
  const started = Promise.withResolvers<void>();
  const exchange = Promise.withResolvers<Response>();
  const world = frontendWorld(own, () =>
    Effect.promise(() => {
      started.resolve();
      return exchange.promise;
    })
  );
  pending.push(world);
  await run(
    Effect.gen(function* () {
      const session = yield* start(world);
      const controller = new AbortController();
      const probing = session.probe(
        new Request(world.probe(), { signal: controller.signal })
      );
      yield* Effect.promise(() => started.promise);
      controller.abort();
      expect(
        (yield* Effect.promise(() => probing).pipe(Effect.timeout("1 second")))
          .status
      ).toBe(503);
      expect(world.stages).toEqual(["subject", "exchange"]);
      // Other probes in this deployment can still use the in-flight exchange.
      exchange.resolve(Response.json({ access_token: "synthetic-access" }));
      expect(
        (yield* Effect.promise(() => session.probe(world.probe()))).status
      ).toBe(200);
      expect(world.stages).toEqual([
        "subject",
        "exchange",
        "identity",
        "probe",
      ]);
    })
  );
});

test("a client retained past its callback cannot send even while the deployment remains open", async () => {
  const world = serve();
  await run(
    Effect.gen(function* () {
      const session = yield* start(world);
      const retained = yield* session.withClient(previewCaller, Effect.succeed);
      const before = [...world.stages];
      const result = yield* Effect.exit(
        retained.unsubscribeOneClick({
          token: CampaignUnsubscribeToken.make("local-unsubscribe"),
        })
      );
      expect(Exit.isFailure(result)).toBe(true);
      expect(world.stages).toEqual(before);
      expect(yield* unsubscribe(session)).toBe("withdrawn");
    })
  );
});

test("each API call has a fresh proof and only the deployment's own identity", async () => {
  const world = serve();
  await run(
    Effect.gen(function* () {
      const session = yield* start(world);
      expect(world.stages).toEqual([]);
      const inbound = world.probe();
      inbound.headers.set("authorization", "Bearer untrusted");
      inbound.headers.set("cookie", "foreign=present");
      const probe = yield* Effect.promise(() => session.probe(inbound));
      expect(probe.status).toBe(200);
      expect(yield* unsubscribe(session)).toBe("withdrawn");
      expect(yield* unsubscribe(session, "second")).toBe("withdrawn");
    })
  );
  expect(world.stages).toEqual([
    "subject",
    "exchange",
    "identity",
    "probe",
    "probe",
    "rpc",
    "probe",
    "rpc",
  ]);
  expect(world.api.unsubscribed).toEqual(["local-unsubscribe", "second"]);
  const { origin } = apiCallerOf(own);
  for (const envelope of world.envelopes) {
    expect(envelope).toEqual({
      method: envelope.method,
      url:
        origin +
        (envelope.method === "GET" ? previewProbePath : previewRpcPath),
      bound: true,
      privateRequest: true,
      authorized: true,
    });
  }
});
test("the authorized API calls ignore an ambient HTTP transport, redirect policy and extra headers", async () => {
  const world = serve();
  const hostile = Object.assign(
    async () => {
      throw new Error("untrusted request");
    },
    { preconnect: () => {} }
  );
  let attempted = 0;
  const capture = Object.assign(
    async () => {
      attempted++;
      return hostile();
    },
    { preconnect: () => {} }
  );
  await run(
    Effect.gen(function* () {
      const session = yield* start(world);
      expect(
        yield* unsubscribe(session).pipe(
          Effect.provideService(FetchHttpClient.Fetch, capture),
          Effect.provideService(FetchHttpClient.RequestInit, {
            headers: { "x-ambient": "untrusted" },
            redirect: "follow",
            credentials: "include",
          })
        )
      ).toBe("withdrawn");
    })
  );
  expect(attempted).toBe(0);
});
test("a replacement frontend and a sibling on the same commit never share authorization", async () => {
  const worlds = [serve(), serve(sibling), serve(updated)];
  const effects = worlds.map((world, i) =>
    Effect.gen(function* () {
      const session = yield* start(world);
      expect(yield* unsubscribe(session, `world-${i}`)).toBe("withdrawn");
    })
  );
  await run(Effect.all(effects, { concurrency: "unbounded" }));
  worlds.forEach((world, i) => {
    expect(world.issued()).toBe(1);
    expect(world.api.unsubscribed).toEqual([`world-${i}`]);
  });
});
test("only the original verified startup can select the identity and the routes", async () => {
  const world = serve();
  const other = serve(sibling);
  const session = start(world);
  world.input.binding.fill(0);
  Object.assign(world.input.env, other.input.env);
  Object.assign(world.dependencies, other.dependencies);
  await run(
    Effect.gen(function* () {
      expect(yield* unsubscribe(yield* session)).toBe("withdrawn");
    })
  );
  expect(world.issued()).toBe(1);
  expect(world.api.unsubscribed).toEqual(["local-unsubscribe"]);
  expect(other.stages).toEqual([]);
});
test("a stale or foreign binding and an absent dependency refuse without looking up a token", async () => {
  const world = serve();
  const next = identityInputFor(updated);
  const wrong = identityInputFor(sibling);
  const invalid = [
    { ...world.input, binding: next.binding },
    { ...world.input, binding: wrong.binding },
    { ...world.input, env: next.env },
    { ...world.input, binding: new Uint8Array() },
    { ...world.input, env: {} },
  ];
  for (const input of invalid) {
    expect(
      await run(Effect.flip(previewFrontendSession(input, world.dependencies)))
    ).toBeInstanceOf(PreviewBackendUnavailable);
  }
  for (const key of Object.keys(world.dependencies)) {
    const dependencies = { ...world.dependencies };
    Reflect.deleteProperty(dependencies, key);
    expect(
      await run(Effect.flip(previewFrontendSession(world.input, dependencies)))
    ).toBeInstanceOf(PreviewBackendUnavailable);
  }
  expect(world.stages).toEqual([]);
});
test("a denied provider never reaches the API, and a denied probe evicts only its own token", async () => {
  const world = serve();
  world.provider.enabled = false;
  await run(
    Effect.gen(function* () {
      const session = yield* start(world);
      yield* refused(unsubscribe(session));
      expect(world.envelopes).toEqual([]);
      world.provider.enabled = true;
      const answer = world.provider.answer;
      world.provider.answer = async () => new Response(null, { status: 401 });
      yield* refused(unsubscribe(session));
      expect(world.envelopes).toHaveLength(1);
      expect(world.issued()).toBe(1);
      world.provider.answer = answer;
      expect(yield* unsubscribe(session)).toBe("withdrawn");
      expect(world.issued()).toBe(2);
    })
  );
  expect(world.api.unsubscribed).toEqual(["local-unsubscribe"]);
});
test("an unhealthy API, a redirect or another revision's response cannot authorize work", async () => {
  const world = serve();
  const other = serve(sibling);
  const answer = world.provider.answer;
  await run(
    Effect.gen(function* () {
      const session = yield* start(world);
      expect(yield* unsubscribe(session)).toBe("withdrawn");
      for (const status of [307, 403, 503]) {
        world.provider.answer = async () =>
          new Response(null, {
            status,
            headers: { location: apiCallerOf(sibling).origin },
          });
        yield* refused(unsubscribe(session));
      }
      world.provider.answer = () =>
        other.api.api.handler(
          new Request(apiCallerOf(sibling).origin + previewProbePath)
        );
      yield* refused(unsubscribe(session));
      world.provider.answer = async (request) => {
        const response = await answer(request);
        if (request.method !== "POST") return response;
        const unverified = new Response(response.body, {
          headers: {
            "content-type": response.headers.get("content-type") ?? "",
          },
        });
        return unverified;
      };
      yield* refused(unsubscribe(session, "unverified-answer"));
    })
  );
  expect(world.api.unsubscribed).toEqual([
    "local-unsubscribe",
    "unverified-answer",
  ]);
  expect(other.api.unsubscribed).toEqual([]);
});
test("a closed deployment scope cannot send another request", async () => {
  const world = serve();
  const session = await run(
    Effect.gen(function* () {
      const active = yield* start(world);
      expect(yield* unsubscribe(active)).toBe("withdrawn");
      return active;
    })
  );
  const before = [...world.stages];
  expect((await session.probe(world.probe())).status).toBe(503);
  expect(
    Exit.isFailure(await Effect.runPromiseExit(unsubscribe(session)))
  ).toBe(true);
  expect(world.stages).toEqual(before);
});

test("every backend failure keeps preview calls out of fallback paths, while domain errors survive", async () => {
  const world = serve();
  await run(
    Effect.gen(function* () {
      const session = yield* start(world);
      const domainError = { _tag: "Refused" } as const;
      const reply = yield* Effect.flip(
        session.withClient(previewCaller, () => Effect.fail(domainError))
      );
      expect(reply).toBe(domainError);
      const defect = yield* Effect.flip(
        session.withClient(previewCaller, () => Effect.die("private detail"))
      );
      expect(defect).toBeInstanceOf(PreviewBackendUnavailable);
      expect(defect.reason).toBe("protocol");
      expect(JSON.stringify(defect)).not.toContain("private detail");
      const timed = yield* Effect.flip(
        session.withClient(previewCaller, () => Effect.never, "150 millis")
      );
      expect(timed).toBeInstanceOf(PreviewBackendUnavailable);
      expect(timed.reason).toBe("timeout");
    })
  );
});

test("a cache callback uses this deployment's receiver without minting an API token", async () => {
  const world = serve();
  const session = await run(
    Effect.gen(function* () {
      const active = yield* start(world);
      const accepted = yield* active.receive(
        yield* Effect.promise(() => world.callback())
      );
      expect(accepted.status).toBe(204);
      const refused = yield* active.receive(
        yield* Effect.promise(() => world.callback(sibling))
      );
      expect(refused.status).not.toBe(204);
      return active;
    })
  );
  const closed = await Effect.runPromise(
    session.receive(await world.callback())
  );
  expect(closed.status).toBe(503);
  expect(world.expiry.calls).toEqual(["tag:workspace-availability-tables"]);
  expect(world.stages).toEqual([]);
});
