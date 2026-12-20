import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { previewDeploymentRecordName } from "@deskohub/workspace-cloud-run/preview-deployment-record";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { Effect, Redacted, type Scope } from "effect";
import { previewFrontendBootstrap } from "./preview-frontend-bootstrap";
import { bootWorld, recordsFor } from "./preview-frontend-bootstrap.test-utils";
import { own, sibling, updated } from "./preview-frontend-session.test-utils";
import { bindingFor } from "./preview-frontend-startup.test-utils";
import { PreviewBackendUnavailable } from "./workspace-backend-preview.server";

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect));
const worlds: ReturnType<typeof bootWorld>[] = [];
const host = (
  expected = own,
  records = recordsFor(bindingFor(expected)),
  subject = expected.deploymentId
) => {
  const world = bootWorld(expected, records, subject);
  worlds.push(world);
  return world;
};
const start = (world: ReturnType<typeof host>) =>
  previewFrontendBootstrap(world.input, world.dependencies);
const refused = async (world: ReturnType<typeof host>) => {
  const refusal = await run(Effect.flip(start(world)));
  expect(refusal).toBeInstanceOf(PreviewBackendUnavailable);
  expect(refusal.reason).toBe("authorization");
  expect(world.envelopes).toEqual([]);
  expect(world.issued()).toBe(0);
};
const nameOf = (target: PreviewProofTarget) => {
  const name = previewDeploymentRecordName(
    target.prNumber,
    target.deploymentId
  );
  if (!name) throw new Error("Missing synthetic version name");
  return name;
};
const untrusted = spyOn(globalThis, "fetch").mockImplementation(
  Object.assign(
    async () => {
      throw new Error("ambient fetch");
    },
    { preconnect: () => {} }
  )
);
afterEach(async () => {
  await Promise.all(worlds.splice(0).map((world) => world.dispose()));
  expect(untrusted).not.toHaveBeenCalled();
});
afterAll(() => {
  untrusted.mockRestore();
});

test("each deployed frontend reads its own private record before any API authorization", async () => {
  const versions = recordsFor(
    ...[own, sibling, updated].map((target) => bindingFor(target))
  );
  const hosts = [own, sibling, updated].map((expected) =>
    host(expected, versions)
  );
  await Promise.all(
    hosts.map(async (world) => {
      const scope = start(world);
      expect(world.stages).toEqual([]);
      const closed = await run(
        Effect.gen(function* () {
          const session = yield* scope;
          expect(world.stages).toEqual(["subject", "exchange"]);
          expect(Object.keys(session).sort()).toEqual([
            "probe",
            "receive",
            "withClient",
          ]);
          const answer = yield* Effect.promise(() =>
            session.probe(world.probe())
          );
          expect(answer.status).toBe(200);
          expect(world.stages).toEqual([
            "subject",
            "exchange",
            "subject",
            "exchange",
            "identity",
            "probe",
          ]);
          return session;
        })
      );
      expect((await closed.probe(world.probe())).status).toBe(503);
      expect(world.issued()).toBe(1);
    })
  );
  expect(versions.reads.sort()).toEqual(
    [own, sibling, updated].map(nameOf).sort()
  );
});

test("another signed deployment cannot read the record even with all of the current deployment's local metadata", async () => {
  const versions = recordsFor(
    ...[own, sibling, updated].map((target) => bindingFor(target))
  );
  for (const [target, subject] of [
    [own, sibling],
    [sibling, own],
    [own, updated],
    [updated, own],
  ] as const) {
    const world = host(target, versions, subject.deploymentId);
    await refused(world);
    expect(world.stages).toEqual(["subject", "exchange"]);
    expect(versions.reads.at(-1)).toBe(nameOf(target));
  }
});

test("the PR number only locates a candidate under that PR's prefix", async () => {
  const world = host();
  world.input.env.VERCEL_GIT_PULL_REQUEST_ID = String(sibling.prNumber);
  await refused(world);
  expect(world.records.reads).toEqual([
    nameOf({ ...own, prNumber: sibling.prNumber }),
  ]);
});

test("unusable local identity or an invalid transport stops before token exchange", async () => {
  const world = host();
  const settings = { ...world.input.env };
  for (const [key, value] of [
    ...[
      "",
      "0",
      "01",
      "1234567890",
      "-1",
      "1.5",
      " 1",
      undefined,
      own.prNumber,
    ].map((value) => ["VERCEL_GIT_PULL_REQUEST_ID", value]),
    ["VERCEL_ENV", "production"],
    ["VERCEL_GIT_REPO_ID", "123"],
    ["VERCEL_GIT_PROVIDER", "gitlab"],
    ["VERCEL_GIT_COMMIT_REF", "main"],
    ["VERCEL_GIT_COMMIT_REF", "dependabot/lockfile"],
    ["VERCEL_GIT_COMMIT_SHA", "abc"],
    ["VERCEL_DEPLOYMENT_ID", "../another"],
    ["VERCEL_URL", "foreign.invalid"],
  ]) {
    Object.assign(world.input.env, settings, { [String(key)]: value });
    await refused(world);
  }
  Object.assign(world.input.env, settings);
  for (const [key, value] of Object.entries(settings)) {
    const env = Object.create({
      [key]: value,
    });
    Object.assign(env, settings);
    Reflect.deleteProperty(env, key);
    world.input.env = env;
    await refused(world);
  }
  world.input.env = settings;
  const db = world.input.databaseUrl;
  Object.assign(world.input, { databaseUrl: "unredacted" });
  await refused(world);
  Object.assign(world.input, { databaseUrl: Redacted.make("invalid") });
  await refused(world);
  Object.assign(world.input, { databaseUrl: db });
  for (const key of Object.keys(world.dependencies)) {
    const saved = { ...world.dependencies };
    Reflect.deleteProperty(world.dependencies, key);
    await refused(world);
    Object.assign(world.dependencies, saved);
  }
  Object.assign(world.input, { binding: bindingFor(own) });
  await refused(world);
  expect(world.stages).toEqual([]);
  expect(world.records.reads).toEqual([]);
});

test("a valid record cannot override a different branch, URL, database or commit", async () => {
  const world = host();
  for (const [key, value] of [
    ["VERCEL_GIT_COMMIT_REF", sibling.headRef],
    ["VERCEL_GIT_COMMIT_SHA", updated.commitSha],
    ["VERCEL_URL", "elsewhere.vercel.app"],
  ] as const) {
    const env = { ...world.input.env };
    Object.assign(world.input.env, { [key]: value });
    await refused(world);
    world.input.env = env;
  }
  const source = Redacted.value(world.input.databaseUrl);
  world.input.databaseUrl = Redacted.make(
    source.replace("ep-", "ep-elsewhere-")
  );
  await refused(world);
  expect(world.records.reads.length).toBe(4);
});

test("no record, no credentials or a failed read gives no session and cannot retry automatically", async () => {
  const world = host();
  const first = start(world);
  world.provider.enabled = false;
  expect(await run(Effect.flip(first))).toBeInstanceOf(
    PreviewBackendUnavailable
  );
  expect(world.records.reads).toEqual([]);
  world.provider.enabled = true;
  const { requestRecord } = world.dependencies;
  let reads = 0;
  Object.assign(world.dependencies, {
    requestRecord: async () => {
      reads++;
      throw new Error("injected");
    },
  });
  await refused(world);
  expect(reads).toBe(1);
  Object.assign(world.dependencies, { requestRecord });
  world.records.versions.clear();
  await refused(world);
  expect(world.records.reads).toHaveLength(1);
});

test("a cold start retains only the original settings and dependencies and reads a new record each time", async () => {
  const world = host();
  Object.defineProperty(world.input.env, "UNRELATED", {
    enumerable: true,
    get() {
      throw new Error("unexpected lookup");
    },
  });
  const open = start(world);
  Object.assign(world.input.env, {
    VERCEL_DEPLOYMENT_ID: sibling.deploymentId,
    VERCEL_GIT_PULL_REQUEST_ID: String(sibling.prNumber),
  });
  Object.assign(world.dependencies, {
    requestRecord: () => {
      throw new Error();
    },
    getSubjectToken: () => {
      throw new Error();
    },
  });
  const status = await run(
    Effect.flatMap(open, (session) =>
      Effect.promise(() => session.probe(world.probe()))
    )
  );
  expect(status.status).toBe(200);
  world.records.versions.clear();
  expect(await run(Effect.flip(open))).toBeInstanceOf(
    PreviewBackendUnavailable
  );
  expect(world.records.reads).toEqual([nameOf(own), nameOf(own)]);
});

test("the subject loader cannot see the caller's other injected dependencies", async () => {
  const world = host();
  const subjects: unknown[] = [];
  const { getSubjectToken } = world.dependencies;
  world.dependencies.getSubjectToken = function (this: unknown) {
    subjects.push(this);
    return getSubjectToken();
  };
  const status = await run(
    Effect.flatMap(start(world), (session) =>
      Effect.promise(() => session.probe(world.probe()))
    )
  );
  expect(status.status).toBe(200);
  expect(subjects).toEqual([undefined, undefined]);
});

test("the storage grant alone cannot approve bytes from a sibling or a previous deployment", async () => {
  const world = host();
  const version = world.records.versions.values().next().value;
  if (!version) throw new Error("Missing synthetic storage version");
  for (const bad of [sibling, updated]) {
    version.bytes = bindingFor(bad);
    await refused(world);
  }
  expect(world.records.reads).toEqual([nameOf(own), nameOf(own)]);
});

test("a second cold start cannot reuse a scoped credential after the provider removes its grant", async () => {
  const world = host();
  const open = start(world);
  const version = world.records.versions.values().next().value;
  if (!version) throw new Error("Missing synthetic storage version");
  await run(
    Effect.gen(function* () {
      const first = yield* open;
      expect(
        (yield* Effect.promise(() => first.probe(world.probe()))).status
      ).toBe(200);
      version.principal = "withdrawn";
      expect(yield* Effect.flip(open)).toBeInstanceOf(
        PreviewBackendUnavailable
      );
    })
  );
  expect(world.issued()).toBe(1);
  expect(world.records.reads).toEqual([nameOf(own), nameOf(own)]);
  expect(world.stages).toEqual([
    "subject",
    "exchange",
    "subject",
    "exchange",
    "identity",
    "probe",
    "subject",
    "exchange",
  ]);
});
