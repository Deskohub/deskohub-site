import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewAccountLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { accountFor, accountName, project, rowFor, stack, uniqueIdFor } from "./account.test-utils.mjs";
import { previewAccountStateKey, readPreviewAccountIdentities } from "./account-inventory.mjs";

// A synthetic sandbox. Every value is a stub; nothing here reaches Google.
const repositoryId = 1015951989;
const accessToken = "stub-access-token";
const bucket = "deskohub-workspace-sandbox-preview-environments-state";
const roles = Object.keys(previewAccountLogicalIds);
const now = () => 1_000_000;

const desiredFor = (pr) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: pr,
    head_sha: "a".repeat(40),
    head_ref: `feat/pr-${pr}`,
  });

/** Sandbox state and accounts by exact name, with a request log. */
const sandbox = () => {
  const objects = new Map();
  const accounts = new Map();
  const calls = [];
  const hooks = [];
  let generation = 100;
  let inFlight = 0;
  let maxInFlight = 0;
  const putObject = (key, body) => objects.set(key, { generation: String(++generation), body });
  const deploy = (desired) => {
    roles.forEach((role, index) => {
      putObject(previewAccountStateKey(desired.environment_id, role), rowFor(desired, role, index));
      accounts.set(desired.resources.service_accounts[role], accountFor(desired, role, index));
    });
  };
  const handle = (url, options) => {
    if (options.method !== "GET" || options.body !== undefined) return Response.json({}, { status: 405 });
    if (url.origin === "https://storage.googleapis.com") {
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
    }
    const match = /^\/v1\/projects\/deskohub-workspace-sandbox\/serviceAccounts\/([^/:]+)$/.exec(url.pathname);
    if (url.origin === "https://iam.googleapis.com" && match && url.search === "") {
      const account = accounts.get(decodeURIComponent(match[1]));
      return account
        ? Response.json(structuredClone(account))
        : Response.json(
            { error: { code: 404, status: "NOT_FOUND", message: `missing for ${accessToken}` } },
            { status: 404 }
          );
    }
    return Response.json({}, { status: 400 });
  };
  const request = async (input, options = {}) => {
    calls.push({ url: String(input), options });
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      // Yield so concurrent reads overlap and hooks can move the state.
      await new Promise((resolve) => setTimeout(resolve, 1));
      const url = new URL(input);
      const response = handle(url, options);
      for (const hook of hooks) hook(url, options);
      return response;
    } finally {
      inFlight -= 1;
    }
  };
  return {
    objects,
    accounts,
    calls,
    hooks,
    putObject,
    deploy,
    request,
    get maxInFlight() {
      return maxInFlight;
    },
  };
};

const read = (world, desired, extra = {}) =>
  readPreviewAccountIdentities({ desired, accessToken, request: world.request, now, ...extra });

const deployed = (pr = 17) => {
  const world = sandbox();
  const desired = desiredFor(pr);
  world.deploy(desired);
  return { world, desired };
};

const keyOf = (desired, role) => previewAccountStateKey(desired.environment_id, role);
const editRow = (world, desired, role, edit) => {
  const { body } = world.objects.get(keyOf(desired, role));
  const next = structuredClone(body);
  edit(next);
  world.putObject(keyOf(desired, role), next);
};

describe("previewAccountStateKey", () => {
  test("names one top-level row per role in the PR's own stage", () => {
    const desired = desiredFor(17);
    assert.deepEqual(roles.sort(), Object.keys(desired.resources.service_accounts).sort());
    assert.equal(
      previewAccountStateKey(desired.environment_id, "api"),
      `${stack}/${desired.environment_id}/PreviewEnvironmentAccountApi.json`
    );
  });
});

describe("readPreviewAccountIdentities", () => {
  test("returns every role's generation and live uniqueId", async () => {
    const { world, desired } = deployed();
    const identities = await read(world, desired);
    assert.deepEqual(
      identities,
      Object.fromEntries(
        roles.map((role, index) => [
          role,
          { generation: world.objects.get(keyOf(desired, role)).generation, uniqueId: uniqueIdFor(index) },
        ])
      )
    );
    assert.equal(Object.getPrototypeOf(identities), Object.prototype);
  });

  test("sends only reads, refusing redirects, to the PR's exact resources", async () => {
    const { world, desired } = deployed();
    await read(world, desired);
    const listUrl = (key) =>
      `https://storage.googleapis.com/storage/v1/b/${bucket}/o?${new URLSearchParams({
        prefix: key,
        maxResults: "10",
        fields: "items(name,generation),nextPageToken",
      })}`;
    const lease = `${stack}/${desired.environment_id}/__lease__.json`;
    const expected = [listUrl(lease), listUrl(lease)];
    for (const role of roles) {
      const key = keyOf(desired, role);
      const email = desired.resources.service_accounts[role];
      expected.push(
        listUrl(key),
        listUrl(key),
        `https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(key)}?alt=media&generation=${world.objects.get(key).generation}`,
        `https://iam.googleapis.com/v1/projects/${project}/serviceAccounts/${encodeURIComponent(email)}`
      );
    }
    assert.deepEqual(world.calls.map(({ url }) => url).sort(), expected.sort());
    for (const { options } of world.calls) {
      assert.equal(options.method, "GET");
      assert.equal(options.body, undefined);
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, `Bearer ${accessToken}`);
    }
  });

  test("reads the roles concurrently, between the two lease checks", async () => {
    const { world, desired } = deployed();
    assert.ok(await read(world, desired));
    assert.ok(world.maxInFlight >= roles.length);
    const lease = encodeURIComponent(`${stack}/${desired.environment_id}/__lease__.json`);
    const leaseCalls = world.calls
      .map(({ url }, index) => (url.includes(`prefix=${lease}`) ? index : -1))
      .filter((index) => index >= 0);
    assert.deepEqual(leaseCalls, [0, world.calls.length - 1]);
  });

  test("never reports absence: any missing row or account is doubt", async () => {
    const world = sandbox();
    const desired = desiredFor(17);
    assert.equal(await read(world, desired), undefined);
    assert.ok(!world.calls.some(({ url }) => url.startsWith("https://iam")));

    for (const role of roles) {
      const missingRow = deployed();
      missingRow.world.objects.delete(keyOf(missingRow.desired, role));
      assert.equal(await read(missingRow.world, missingRow.desired), undefined, role);

      const missingAccount = deployed();
      missingAccount.world.accounts.delete(missingAccount.desired.resources.service_accounts[role]);
      assert.equal(await read(missingAccount.world, missingAccount.desired), undefined, role);
    }
  });

  test("refuses invalid desired, credentials and request before any read", async () => {
    const { world, desired } = deployed();
    const tampered = structuredClone(desired);
    tampered.resources.service_accounts.api = `other@${project}.iam.gserviceaccount.com`;
    const otherStage = structuredClone(desired);
    otherStage.resources.state.stage = "wp-000000-1";
    for (const options of [
      { desired: tampered },
      { desired: otherStage },
      { desired: undefined },
      { accessToken: "" },
      { accessToken: "bad token" },
      { request: "fetch" },
      { now: 0 },
    ]) {
      assert.equal(await read(world, desired, options), undefined);
    }
    assert.equal(await readPreviewAccountIdentities(undefined), undefined);
    assert.equal(world.calls.length, 0);
  });

  test("waits out a live deploy lease before and after the reads", async () => {
    const { world, desired } = deployed();
    const leaseKey = `${stack}/${desired.environment_id}/__lease__.json`;
    world.putObject(leaseKey, { token: "deploy", expiresAt: now() + 1 });
    assert.equal(await read(world, desired), undefined);
    assert.ok(!world.calls.some(({ url }) => url.startsWith("https://iam")));

    world.putObject(leaseKey, { token: "deploy", expiresAt: now() });
    assert.ok(await read(world, desired));
    world.putObject(leaseKey, { token: "migrated:dynamodb", expiresAt: 0 });
    assert.equal(await read(world, desired), undefined);
    world.putObject(leaseKey, { token: "deploy" });
    assert.equal(await read(world, desired), undefined);

    const late = deployed();
    let accountReads = 0;
    late.world.hooks.push((url) => {
      if (url.origin === "https://iam.googleapis.com" && ++accountReads === roles.length) {
        late.world.putObject(`${stack}/${late.desired.environment_id}/__lease__.json`, {
          token: "deploy",
          expiresAt: now() + 60_000,
        });
      }
    });
    assert.equal(await read(late.world, late.desired), undefined);
  });

  test("detects any row whose generation moves during the reads", async () => {
    for (const role of roles) {
      const { world, desired } = deployed();
      const key = keyOf(desired, role);
      let moved = false;
      world.hooks.push((url) => {
        if (!moved && url.origin === "https://iam.googleapis.com") {
          moved = true;
          world.putObject(key, structuredClone(world.objects.get(key).body));
        }
      });
      assert.equal(await read(world, desired), undefined, role);
    }
    // A row replaced between listing and reading is gone at that generation.
    const { world, desired } = deployed();
    const key = keyOf(desired, "worker");
    world.hooks.push((url) => {
      if (url.search.includes("prefix=") && decodeURIComponent(url.search).includes(key)) {
        world.putObject(key, structuredClone(world.objects.get(key).body));
      }
    });
    assert.equal(await read(world, desired), undefined);
  });

  test("refuses interrupted, adopted, foreign or misplaced rows", async () => {
    const cases = {
      creating: (row) => (row.status = "creating"),
      replaced: (row) => (row.status = "replaced"),
      unknownStatus: (row) => (row.status = "ready"),
      adopting: (row) => (row.adopting = true),
      adoptionBlocked: (row) => (row.adoptionBlocked = true),
      type: (row) => (row.resourceType = "GCP.CloudTasks.Queue"),
      logicalId: (row) => (row.logicalId = "PreviewEnvironmentAccountWorker"),
      nested: (row) => (row.fqn = `Parent/${row.logicalId}`),
      namespace: (row) => (row.namespace = "Parent"),
      providerMode: (row) => (row.providerMode = "local"),
      retained: (row) => (row.removalPolicy = "retain"),
      kind: (row) => (row.kind = "data"),
      noProps: (row) => delete row.props,
      arrayAttr: (row) => (row.attr = []),
    };
    for (const [name, edit] of Object.entries(cases)) {
      const { world, desired } = deployed();
      editRow(world, desired, "tasks-invoker", edit);
      assert.equal(await read(world, desired), undefined, name);
    }
  });

  test("requires the declared props and canonical, ungranted, enabled attributes", async () => {
    const otherEmail = `wp-000000-1-api@${project}.iam.gserviceaccount.com`;
    const cases = {
      propsProject: (row) => (row.props.project = "deskohub-workspace-production"),
      propsAccountId: (row) => (row.props.accountId = "wp-000000-1-api"),
      propsDisplayName: (row) => (row.props.displayName = "API"),
      propsDescription: (row) => (row.props.description = "x"),
      attrName: (row) => (row.attr.name = accountName(otherEmail)),
      attrProject: (row) => (row.attr.project = "other"),
      attrAccountId: (row) => (row.attr.accountId = "wp-000000-1-api"),
      attrEmail: (row) => (row.attr.email = otherEmail),
      noUniqueId: (row) => delete row.attr.uniqueId,
      numericUniqueId: (row) => (row.attr.uniqueId = 1),
      badUniqueId: (row) => (row.attr.uniqueId = "01"),
      disabled: (row) => (row.attr.disabled = true),
      displayName: (row) => (row.attr.displayName = "API"),
      description: (row) => (row.attr.description = "API"),
      grants: (row) => (row.attr.iamGrants = [{ role: "roles/owner" }]),
      bindings: (row) => (row.bindings = [{ iam: [] }]),
      extraAttr: (row) => (row.attr.keys = []),
    };
    for (const [name, edit] of Object.entries(cases)) {
      const { world, desired } = deployed();
      editRow(world, desired, "api", edit);
      assert.equal(await read(world, desired), undefined, name);
    }
    // Explicitly empty or enabled values are the declared account.
    const { world, desired } = deployed();
    editRow(world, desired, "api", (row) => {
      row.attr.disabled = false;
      row.attr.displayName = "";
      row.attr.iamGrants = [];
    });
    assert.ok(await read(world, desired));
  });

  test("requires the live account to be the recorded, owned and enabled one", async () => {
    const cases = {
      recreated: (account) => (account.uniqueId = "999999999999999999999"),
      disabled: (account) => (account.disabled = true),
      name: (account) => (account.name = accountName(`x@${project}.iam.gserviceaccount.com`)),
      project: (account) => (account.projectId = "other"),
      email: (account) => (account.email = `x@${project}.iam.gserviceaccount.com`),
      unowned: (account) => delete account.description,
      otherStack: (account) => (account.description = account.description.replace(stack.toLowerCase(), "otherstack")),
      otherStage: (account) => (account.description = account.description.replace(/wp-[^ ]+/, "wp-000000-1")),
      otherId: (account) => (account.description = account.description.replace("accountapi", "accountworker")),
      userDescription: (account) => (account.description += "\nnote"),
    };
    for (const [name, edit] of Object.entries(cases)) {
      const { world, desired } = deployed();
      edit(world.accounts.get(desired.resources.service_accounts.api));
      assert.equal(await read(world, desired), undefined, name);
    }
    const { world, desired } = deployed();
    world.accounts.get(desired.resources.service_accounts.api).disabled = false;
    assert.ok(await read(world, desired));
  });

  test("requires distinct uniqueIds across roles", async () => {
    const { world, desired } = deployed();
    const shared = uniqueIdFor(0);
    editRow(world, desired, "worker", (row) => (row.attr.uniqueId = shared));
    world.accounts.get(desired.resources.service_accounts.worker).uniqueId = shared;
    assert.equal(await read(world, desired), undefined);
  });

  test("never adopts another PR's accounts", async () => {
    const world = sandbox();
    const mine = desiredFor(17);
    world.deploy(desiredFor(170));
    assert.equal(await read(world, mine), undefined);
  });

  test("never throws or leaks provider errors, bodies or tokens", async () => {
    const { world, desired } = deployed();
    const secret = "provider-secret-message";
    const failures = [
      async () => {
        throw new Error(`${secret} ${accessToken}`);
      },
      async () => new Response(`{"error":"${secret}"}`, { status: 500 }),
      async () => new Response("not json", { status: 200 }),
      async () => Response.json({ error: { code: 404, status: "UNAVAILABLE", message: secret } }, { status: 404 }),
      async () => new Response(null, { status: 302, headers: { Location: "https://example.com" } }),
      async () => ({ status: 200, json: async () => ({}) }),
      async () =>
        new Response("x".repeat(16), { status: 200, headers: { "content-length": String(2 * 1024 * 1024) } }),
    ];
    for (const failure of failures) {
      for (const origin of ["https://storage", "https://iam"]) {
        const request = (input, options) =>
          String(input).startsWith(origin) ? failure(input, options) : world.request(input, options);
        const result = await read(world, desired, { request });
        assert.equal(result, undefined);
      }
    }
    const throwingNow = () => {
      throw new Error(secret);
    };
    world.putObject(`${stack}/${desired.environment_id}/__lease__.json`, { token: "deploy", expiresAt: 0 });
    assert.equal(await read(world, desired, { now: throwingNow }), undefined);
  });
});
