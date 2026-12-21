import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readFoundationGrantState } from "./foundation-grants.mjs";
import {
  foundationGrantLogicalIds as ids,
  foundationGrantRows,
  memberRow,
  sandboxProject,
} from "./foundation-grants.test-utils.mjs";

// A synthetic sandbox. Every value is a stub; nothing here reaches Google.
const repositoryId = 1015951989;
const accessToken = "stub-access-token";
const bucket = "deskohub-workspace-sandbox-preview-environments-state";
const stack = "DeskohubWorkspacePreviewEnvironment";
const now = () => 1_000_000;
const headSha = "a".repeat(40);

const desiredFor = (pr, sha = headSha) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: sha,
    head_ref: `feat/pr-${pr}`,
  });

const keyOf = (desired, logicalId) => `${stack}/${desired.environment_id}/${logicalId}.json`;
const leaseKey = (desired) => keyOf(desired, "__lease__");

/** Sandbox state by exact key, with a request log. */
const sandbox = () => {
  const objects = new Map();
  const calls = [];
  const hooks = [];
  let generation = 100;
  const putObject = (key, body) => objects.set(key, { generation: String(++generation), body });
  const deploy = (desired, options) => {
    for (const [logicalId, row] of foundationGrantRows(desired, options)) {
      putObject(keyOf(desired, logicalId), row);
    }
  };
  const handle = (url, options) => {
    if ((options.method ?? "GET") !== "GET" || options.body !== undefined) {
      return Response.json({}, { status: 405 });
    }
    if (url.origin !== "https://storage.googleapis.com") return Response.json({}, { status: 400 });
    const listing = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
    const media = /^\/storage\/v1\/b\/([^/]+)\/o\/([^/]+)$/.exec(url.pathname);
    if ((listing ?? media)?.[1] !== bucket) {
      return Response.json({ error: { code: 404, message: "No bucket" } }, { status: 404 });
    }
    if (listing) {
      const prefix = url.searchParams.get("prefix");
      const items = [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(([name, { generation }]) => ({ name, generation }));
      return Response.json(items.length ? { items } : {});
    }
    const object = objects.get(decodeURIComponent(media[2]));
    if (!object || object.generation !== url.searchParams.get("generation")) {
      return Response.json({ error: { code: 404, message: "No such object" } }, { status: 404 });
    }
    return Response.json(structuredClone(object.body));
  };
  const request = async (input, options = {}) => {
    calls.push({ url: String(input), options });
    // Yield so concurrent calls overlap and hooks can move the state.
    await new Promise((resolve) => setTimeout(resolve, 1));
    const url = new URL(input);
    const response = handle(url, options);
    for (const hook of hooks) hook(url, options);
    return response;
  };
  return { objects, calls, hooks, putObject, deploy, request };
};

const read = (world, desired, extra = {}) =>
  readFoundationGrantState({ desired, accessToken, request: world.request, now, ...extra });

const deployed = (pr = 17, options) => {
  const world = sandbox();
  const desired = desiredFor(pr);
  world.deploy(desired, options);
  return { world, desired };
};

const expectedAll = (world, desired) =>
  Object.fromEntries(
    Object.values(ids).map((logicalId) => [logicalId, world.objects.get(keyOf(desired, logicalId)).generation])
  );

/** Moves the state once, on the first row read. */
const onFirstRowRead = (world, move) => {
  let moved = false;
  world.hooks.push((url) => {
    if (!moved && url.pathname.includes("/o/")) {
      moved = true;
      move();
    }
  });
};

describe("readFoundationGrantState", () => {
  test("maps every foundation grant to its settled row's generation", async () => {
    const { world, desired } = deployed();
    const result = await read(world, desired);
    assert.deepEqual(result, expectedAll(world, desired));
    assert.deepEqual(Object.keys(result), Object.values(ids));
    assert.equal(Object.getPrototypeOf(result), Object.prototype);
    for (const generation of Object.values(result)) assert.match(generation, /^[1-9][0-9]*$/);
  });

  test("accepts accessor grants that name the secret by project ID", async () => {
    const { world, desired } = deployed(17, { secretParent: sandboxProject });
    assert.deepEqual(await read(world, desired), expectedAll(world, desired));
    // Resolve the provider's project spelling from one pinned observation.
    assert.equal(world.calls.filter(({ url }) => new URL(url).pathname.includes("/o/")).length, Object.keys(ids).length);
  });

  test("checks the settings parent independently of the database", async () => {
    const { world, desired } = deployed();
    for (const [id, row] of foundationGrantRows(desired, { secretParent: sandboxProject })) {
      if (id !== ids.settingsApi && id !== ids.settingsWorker) continue;
      world.putObject(keyOf(desired, id), row);
      const result = await read(world, desired);
      if (id === ids.settingsApi) assert.equal(result, undefined);
      else assert.ok(result);
    }
  });

  test("refuses accessor grants that name the secret differently", async () => {
    const { world, desired } = deployed();
    const [, [, worker]] = foundationGrantRows(desired, { secretParent: sandboxProject });
    world.putObject(keyOf(desired, ids.accessorWorker), worker);
    assert.equal(await read(world, desired), undefined);
  });

  test("reads only the state bucket, by GET, for its own stage's keys", async () => {
    const { world, desired } = deployed();
    assert.notEqual(await read(world, desired), undefined);
    const prefix = `${stack}/${desired.environment_id}/`;
    for (const { url, options } of world.calls) {
      const parsed = new URL(url);
      assert.equal(parsed.origin, "https://storage.googleapis.com");
      assert.equal(options.method ?? "GET", "GET");
      assert.equal(options.body, undefined);
      const key = parsed.searchParams.get("prefix") ?? decodeURIComponent(parsed.pathname.split("/o/")[1]);
      assert.ok(key.startsWith(prefix), key);
    }
  });

  test("lists every grant key again and checks the lease on both sides", async () => {
    const { world, desired } = deployed();
    assert.notEqual(await read(world, desired), undefined);
    const listings = world.calls
      .map(({ url }) => new URL(url))
      .filter((url) => url.pathname.endsWith("/o"))
      .map((url) => url.searchParams.get("prefix"));
    for (const logicalId of Object.values(ids)) {
      assert.equal(listings.filter((key) => key === keyOf(desired, logicalId)).length, 2, logicalId);
    }
    assert.equal(listings[0], leaseKey(desired));
    assert.equal(listings.at(-1), leaseKey(desired));
  });

  describe("unsupported caller input", () => {
    const { world, desired } = deployed();
    const cases = {
      "no options": () => readFoundationGrantState(),
      "no desired": () => read(world, undefined),
      "a non-canonical environment": () => read(world, { ...desired, environment_id: "wp-000000-1" }),
      "another repository": () =>
        read(
          world,
          desiredPreviewEnvironment({
            repository_id: repositoryId + 1,
            pr_number: 17,
            head_sha: headSha,
            head_ref: "feat/pr-17",
          })
        ),
      "a malformed token": () => read(world, desired, { accessToken: "bad token" }),
      "no transport": () => read(world, desired, { request: undefined }),
      "a non-function transport": () => read(world, desired, { request: "fetch" }),
      "a non-function clock": () => read(world, desired, { now: 1 }),
    };
    for (const [name, run] of Object.entries(cases)) {
      test(name, async () => {
        const before = world.calls.length;
        assert.equal(await run(), undefined);
        assert.equal(world.calls.length, before);
      });
    }
  });

  describe("the stage lease", () => {
    test("a live lease before the reads", async () => {
      const { world, desired } = deployed();
      world.putObject(leaseKey(desired), { token: "deploy", expiresAt: now() + 1 });
      assert.equal(await read(world, desired), undefined);
    });

    test("an expired lease reads as no deploy", async () => {
      const { world, desired } = deployed();
      world.putObject(leaseKey(desired), { token: "deploy", expiresAt: now() - 1 });
      assert.deepEqual(await read(world, desired), expectedAll(world, desired));
    });

    test("a migrated stage", async () => {
      const { world, desired } = deployed();
      world.putObject(leaseKey(desired), { token: "migrated:dynamodb", expiresAt: 0 });
      assert.equal(await read(world, desired), undefined);
    });

    test("a malformed lease", async () => {
      const { world, desired } = deployed();
      world.putObject(leaseKey(desired), { token: "deploy" });
      assert.equal(await read(world, desired), undefined);
    });

    test("a lease taken during the reads", async () => {
      const { world, desired } = deployed();
      onFirstRowRead(world, () =>
        world.putObject(leaseKey(desired), { token: "deploy", expiresAt: now() + 60_000 })
      );
      assert.equal(await read(world, desired), undefined);
    });
  });

  describe("missing rows", () => {
    test("an empty stage", async () => {
      const world = sandbox();
      assert.equal(await read(world, desiredFor(17)), undefined);
    });

    for (const logicalId of Object.values(ids)) {
      test(logicalId, async () => {
        const { world, desired } = deployed();
        world.objects.delete(keyOf(desired, logicalId));
        assert.equal(await read(world, desired), undefined);
      });
    }
  });

  describe("rows that are not exactly the canonical grant", () => {
    const cases = {
      "not an object": () => ["grant"],
      "null": () => null,
      "unsettled": (row) => ({ ...row, status: "updating" }),
      "an unknown status": (row) => ({ ...row, status: "pending" }),
      "adopting": (row) => ({ ...row, adopting: true }),
      "adoption blocked": (row) => ({ ...row, adoptionBlocked: true }),
      "a data row": (row) => ({ ...row, kind: "data" }),
      "another resource type": (row) => ({ ...row, resourceType: "GCP.IAM.Policy" }),
      "a nested FQN": (row) => ({ ...row, fqn: `Parent/${row.logicalId}` }),
      "a namespace": (row) => ({ ...row, namespace: "Parent" }),
      "another logical ID": (row) => ({ ...row, logicalId: `${row.logicalId}X` }),
      "a retained removal policy": (row) => ({ ...row, removalPolicy: "retain" }),
      "bindings": (row) => ({ ...row, bindings: [{ sid: "x" }] }),
      "malformed bindings": (row) => ({ ...row, bindings: {} }),
      "no props": ({ props: _, ...row }) => row,
      "props with a condition": (row) => ({ ...row, props: { ...row.props, condition: {} } }),
      "props missing the member": (row) => {
        const { member: _, ...props } = row.props;
        return { ...row, props };
      },
      "attr with an etag": (row) => ({ ...row, attr: { ...row.attr, etag: "BwU=" } }),
      "another kind": (row) => ({ ...row, props: { ...row.props, kind: "run.service" } }),
      "another role in attr": (row) => ({ ...row, attr: { ...row.attr, role: "roles/owner" } }),
      "a bare email member": (row) => ({
        ...row,
        props: { ...row.props, member: row.props.member.replace(/^serviceAccount:/, "") },
      }),
    };
    for (const logicalId of [ids.accessorApi, ids.tokenCreator, ids.actAsWorker]) {
      for (const [name, change] of Object.entries(cases)) {
        test(`${logicalId}: ${name}`, async () => {
          const { world, desired } = deployed();
          const key = keyOf(desired, logicalId);
          world.putObject(key, change(world.objects.get(key).body));
          assert.equal(await read(world, desired), undefined);
        });
      }
    }

    test("a non-JSON row", async () => {
      const { world, desired } = deployed();
      const inner = world.request;
      const request = async (input, options) =>
        decodeURIComponent(new URL(input).pathname).endsWith(`${ids.actAsApi}.json`)
          ? new Response("not json")
          : inner(input, options);
      assert.equal(await read(world, desired, { request }), undefined);
    });
  });

  describe("foreign grants", () => {
    const rewrite = (logicalId, change) => async () => {
      const { world, desired } = deployed();
      const key = keyOf(desired, logicalId);
      const row = world.objects.get(key).body;
      const grant = change(row.props, desired);
      world.putObject(key, memberRow(logicalId, grant));
      assert.equal(await read(world, desired), undefined);
    };
    test("another PR's secret", rewrite(ids.accessorApi, (grant) => ({
      ...grant,
      name: grant.name.replace(/-database$/, "-other"),
    })));
    test("a secret in another project", rewrite(ids.accessorWorker, (grant) => ({
      ...grant,
      name: grant.name.replace(/^projects\/[^/]+/, "projects/another-project"),
    })));
    test("another invoker account", rewrite(ids.tokenCreator, (grant, desired) => ({
      ...grant,
      name: grant.name.replace(
        desired.resources.service_accounts["tasks-invoker"],
        desired.resources.service_accounts["scheduler-invoker"]
      ),
    })));
    test("another token creator", rewrite(ids.tokenCreator, (grant, desired) => ({
      ...grant,
      member: `serviceAccount:${desired.resources.service_accounts.worker}`,
    })));
    test("the invoker grant on a secret", rewrite(ids.actAsApi, (grant, desired) => ({
      ...grant,
      kind: "secretmanager.secret",
      name: `projects/${sandboxProject}/secrets/${desired.environment_id}-database`,
    })));

    test("another PR's row copied under this stage's key", async () => {
      const { world, desired } = deployed(17);
      const other = desiredFor(18);
      const [[, row]] = foundationGrantRows(other);
      world.putObject(keyOf(desired, ids.accessorApi), row);
      assert.equal(await read(world, desired), undefined);
    });
  });

  describe("swapped rows", () => {
    const swaps = {
      "the accessors": [ids.accessorApi, ids.accessorWorker],
      "the settings accessors": [ids.settingsApi, ids.settingsWorker],
      "database access and settings access": [ids.settingsApi, ids.accessorApi],
      "the act-as grants": [ids.actAsApi, ids.actAsWorker],
      "the token creator and an act-as grant": [ids.tokenCreator, ids.actAsApi],
      "an accessor and an act-as grant": [ids.accessorWorker, ids.actAsWorker],
    };
    for (const [name, [left, right]] of Object.entries(swaps)) {
      test(`${name}, logical IDs included`, async () => {
        const { world, desired } = deployed();
        const leftRow = world.objects.get(keyOf(desired, left)).body;
        const rightRow = world.objects.get(keyOf(desired, right)).body;
        world.putObject(keyOf(desired, left), rightRow);
        world.putObject(keyOf(desired, right), leftRow);
        assert.equal(await read(world, desired), undefined);
      });

      test(`${name}, grants only`, async () => {
        const { world, desired } = deployed();
        const leftRow = world.objects.get(keyOf(desired, left)).body;
        const rightRow = world.objects.get(keyOf(desired, right)).body;
        world.putObject(keyOf(desired, left), memberRow(left, rightRow.props));
        world.putObject(keyOf(desired, right), memberRow(right, leftRow.props));
        assert.equal(await read(world, desired), undefined);
      });
    }
  });

  describe("generation drift", () => {
    test("a row rewritten during the reads", async () => {
      const { world, desired } = deployed();
      const key = keyOf(desired, ids.actAsWorker);
      onFirstRowRead(world, () => world.putObject(key, world.objects.get(key).body));
      assert.equal(await read(world, desired), undefined);
    });

    test("a row deleted during the reads", async () => {
      const { world, desired } = deployed();
      onFirstRowRead(world, () => world.objects.delete(keyOf(desired, ids.tokenCreator)));
      assert.equal(await read(world, desired), undefined);
    });

    test("a malformed listed generation", async () => {
      const { world, desired } = deployed();
      world.objects.get(keyOf(desired, ids.accessorWorker)).generation = "0";
      assert.equal(await read(world, desired), undefined);
    });

    test("a later read reports the new generation", async () => {
      const { world, desired } = deployed();
      const first = await read(world, desired);
      const key = keyOf(desired, ids.accessorApi);
      world.putObject(key, world.objects.get(key).body);
      const second = await read(world, desired);
      assert.notEqual(second[ids.accessorApi], first[ids.accessorApi]);
      assert.deepEqual(second, expectedAll(world, desired));
    });
  });

  describe("concurrent same-head siblings", () => {
    test("sibling PRs at the same head read only their own stages", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      const sibling = desiredFor(18);
      assert.equal(desired.version.head_sha, sibling.version.head_sha);
      world.deploy(desired);
      world.deploy(sibling);
      const [mine, theirs] = await Promise.all([read(world, desired), read(world, sibling)]);
      assert.deepEqual(mine, expectedAll(world, desired));
      assert.deepEqual(theirs, expectedAll(world, sibling));
      for (const logicalId of Object.values(ids)) assert.notEqual(mine[logicalId], theirs[logicalId]);
    });

    test("a sibling's rows never stand in for missing ones", async () => {
      const world = sandbox();
      world.deploy(desiredFor(18));
      assert.equal(await read(world, desiredFor(17)), undefined);
    });

    test("concurrent reads of one head agree", async () => {
      const { world, desired } = deployed();
      const results = await Promise.all([read(world, desired), read(world, desired), read(world, desired)]);
      for (const result of results) assert.deepEqual(result, expectedAll(world, desired));
    });

    test("a sibling deploy during the reads leaves this stage's answer", async () => {
      const world = sandbox();
      const desired = desiredFor(17);
      const sibling = desiredFor(18);
      world.deploy(desired);
      world.deploy(sibling);
      onFirstRowRead(world, () => {
        world.putObject(leaseKey(sibling), { token: "deploy", expiresAt: now() + 60_000 });
        world.deploy(sibling);
      });
      assert.deepEqual(await read(world, desired), expectedAll(world, desired));
    });
  });

  describe("uncertain reads", () => {
    const failing = (world, predicate, response) => {
      const inner = world.request;
      return async (input, options) => (predicate(new URL(input)) ? response() : inner(input, options));
    };
    const cases = {
      "an unreadable listing": [(url) => url.pathname.endsWith("/o"), () => Response.json({}, { status: 500 })],
      "a forbidden row": [(url) => url.pathname.includes("/o/"), () => Response.json({}, { status: 403 })],
      "a paged listing": [
        (url) => url.pathname.endsWith("/o"),
        () => Response.json({ items: [], nextPageToken: "more" }),
      ],
      "a redirect": [
        (url) => url.pathname.includes("/o/"),
        () => new Response(null, { status: 302, headers: { location: "https://example.com/" } }),
      ],
      "a throwing transport": [
        (url) => url.pathname.includes("/o/"),
        () => {
          throw new Error(`boom ${accessToken}`);
        },
      ],
    };
    for (const [name, [predicate, response]] of Object.entries(cases)) {
      test(name, async () => {
        const { world, desired } = deployed();
        const request = failing(world, predicate, response);
        assert.equal(await read(world, desired, { request }), undefined);
      });
    }
  });
});
