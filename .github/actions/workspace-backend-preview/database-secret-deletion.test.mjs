import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewDatabaseSecretLogicalIds,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { previewDatabaseSecretStateKey, readPreviewSettingsSecret } from "./environment-secret.mjs";
import { previewStateKey } from "./preview-state.mjs";
import { deleteDrainedDatabaseSecret, deleteDrainedSettingsSecret } from "./secret-deletion.mjs";

// A synthetic sandbox. Every value is a stub; nothing here reaches Google.
const accessToken = "stub-access-token";
const project = "deskohub-workspace-sandbox";
const projectNumber = "759037106024";
const bucket = "deskohub-workspace-sandbox-preview-environments-state";
const stack = "DeskohubWorkspacePreviewEnvironment";
const logicalId = previewDatabaseSecretLogicalIds.secret;
const createTime = "2026-12-01T10:00:00.123456Z";
const etag = '"16a1b2c3d4e5f6"';
const versionCreateTime = "2026-12-01T10:05:00.5Z";
const versionEtag = '"version-one"';
const policyEtag = "BwYAAAAAAAA=";
const secretApi = "https://secretmanager.googleapis.com/v1";

const desiredFor = (pr) =>
  desiredPreviewEnvironment({
    repository_id: 1015951989,
    pr_number: pr,
    // Same head for every PR: siblings differ only by PR number.
    head_sha: "a".repeat(40),
    head_ref: "feat/shared-head",
  });

const secretIdOf = (desired, purpose = "database") => `${desired.environment_id}-${purpose}`;
const secretUrl = (desired) => `${secretApi}/projects/${project}/secrets/${secretIdOf(desired)}`;
const replication = () => ({ userManaged: { replicas: [{ location: "europe-west1" }] } });
const versionStatus = () => ({ userManaged: { replicas: [{ location: "europe-west1" }] } });

const rowFor = (desired, secret, logicalId, purpose) => ({
  kind: "resource",
  resourceType: "GCP.SecretManager.Secret",
  fqn: logicalId,
  logicalId,
  instanceId: "stub-instance",
  providerVersion: 1,
  status: "deleting",
  downstream: [],
  bindings: [],
  props: { secretId: secretIdOf(desired, purpose), replication: replication() },
  attr: {
    name: secret.name,
    secretId: secretIdOf(desired, purpose),
    project,
    labels: {},
    annotations: {},
    replication: replication(),
    createTime: secret.createTime,
    etag: secret.etag,
    topics: [],
    versionAliases: {},
  },
});

const secretFor = (desired, purpose = "database", id = logicalId) => ({
  name: `projects/${projectNumber}/secrets/${secretIdOf(desired, purpose)}`,
  replication: replication(),
  createTime,
  labels: {
    "alchemy-stack": stack.toLowerCase(),
    "alchemy-stage": desired.environment_id,
    "alchemy-id": id.toLowerCase(),
  },
  etag,
});

const versionFor = (desired, number = "1", purpose = "database") => ({
  name: `projects/${projectNumber}/secrets/${secretIdOf(desired, purpose)}/versions/${number}`,
  createTime: versionCreateTime,
  state: "ENABLED",
  replicationStatus: versionStatus(),
  etag: versionEtag,
  clientSpecifiedPayloadChecksum: true,
});

const notFound = () =>
  Response.json({ error: { code: 404, status: "NOT_FOUND", message: `gone ${accessToken}` } }, { status: 404 });

/**
 * State rows and secrets by ID, with a request log. `hooks` run after each
 * request is handled; `replies` can replace a reply by method and path suffix.
 */
const sandbox = () => {
  const objects = new Map();
  const secrets = new Map();
  const calls = [];
  const hooks = [];
  const replies = [];
  let generation = 100;
  const putObject = (key, body) => objects.set(key, { generation: String(++generation), body });
  const deploy = (desired, purpose = "database") => {
    const id = purpose === "settings" ? "PreviewEnvironmentSettingsSecret" : logicalId;
    const meta = secretFor(desired, purpose, id);
    putObject(previewStateKey(desired.environment_id, id), rowFor(desired, meta, id, purpose));
    secrets.set(secretIdOf(desired, purpose), {
      meta,
      versions: [versionFor(desired, "1", purpose)],
      numbered: new Map([["1", versionFor(desired, "1", purpose)]]),
      policy: { version: 1, etag: policyEtag },
    });
  };
  const handleStorage = (url) => {
    const listing = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
    const media = /^\/storage\/v1\/b\/([^/]+)\/o\/([^/]+)$/.exec(url.pathname);
    if ((listing ?? media)?.[1] !== bucket) return Response.json({}, { status: 404 });
    if (listing) {
      const prefix = url.searchParams.get("prefix");
      const items = [...objects]
        .filter(([key]) => key.startsWith(prefix))
        .map(([name, { generation }]) => ({ name, generation }));
      return Response.json(items.length ? { items } : {});
    }
    const object = objects.get(decodeURIComponent(media[2]));
    if (!object || object.generation !== url.searchParams.get("generation")) return Response.json({}, { status: 404 });
    return Response.json(structuredClone(object.body));
  };
  const handleSecret = (url, options) => {
    const match = /^\/v1\/projects\/deskohub-workspace-sandbox\/secrets\/([^/:]+)(.*)$/.exec(url.pathname);
    if (!match) return Response.json({}, { status: 400 });
    const [, id, rest] = match;
    const secret = secrets.get(decodeURIComponent(id));
    if (options.method === "DELETE") {
      if (rest !== "" || options.body !== undefined) return Response.json({}, { status: 400 });
      if (!secret) return notFound();
      if (url.searchParams.get("etag") !== secret.meta.etag) {
        return Response.json({ error: { code: 400, status: "FAILED_PRECONDITION" } }, { status: 400 });
      }
      secrets.delete(decodeURIComponent(id));
      return Response.json({});
    }
    if (options.method !== "GET" || options.body !== undefined) return Response.json({}, { status: 405 });
    if (!secret) return notFound();
    if (rest === "" && url.search === "") return Response.json(structuredClone(secret.meta));
    if (rest === ":getIamPolicy" && url.searchParams.get("options.requestedPolicyVersion") === "3") {
      return Response.json(structuredClone(secret.policy));
    }
    if (rest === "/versions" && url.searchParams.get("pageSize") === "2") {
      return Response.json({ versions: structuredClone(secret.versions) });
    }
    const numbered = /^\/versions\/([0-9]+)$/.exec(rest);
    if (numbered && url.search === "") {
      const version = secret.numbered.get(numbered[1]);
      return version ? Response.json(structuredClone(version)) : notFound();
    }
    return Response.json({}, { status: 400 });
  };
  const request = async (input, options = {}) => {
    calls.push({ url: String(input), options });
    await new Promise((resolve) => setTimeout(resolve, 1));
    const url = new URL(input);
    if (url.pathname.endsWith(":access")) throw new Error("payload access is forbidden");
    const replaced = replies.find((reply) => reply.method === options.method && reply.matches(url));
    const response = replaced
      ? replaced.reply(url, options)
      : url.origin === "https://storage.googleapis.com"
        ? handleStorage(url)
        : url.origin === "https://secretmanager.googleapis.com"
          ? handleSecret(url, options)
          : Response.json({}, { status: 400 });
    for (const hook of hooks) hook(url, options);
    return response;
  };
  return { objects, secrets, calls, hooks, replies, putObject, deploy, request };
};

/** One deployed PR and a same-head sibling, with the verified expectations. */
const drained = (pr = 17) => {
  const world = sandbox();
  const desired = desiredFor(pr);
  const sibling = desiredFor(pr + 1);
  world.deploy(desired);
  world.deploy(sibling);
  const key = previewDatabaseSecretStateKey(desired.environment_id);
  const lease = `${stack}/${desired.environment_id}/__lease__.json`;
  world.putObject(lease, { token: "synthetic-owner", expiresAt: Date.now() + 60_000 });
  const secret = { generation: world.objects.get(key).generation, createTime, etag };
  const version = { version: "1", createTime: versionCreateTime, etag: versionEtag };
  const authorized = [];
  const input = {
    desired,
    secret,
    version,
    policyEtag,
    accessToken,
    request: world.request,
    authorize: async () => {
      authorized.push(world.calls.length);
      return true;
    },
  };
  return { world, desired, sibling, key, lease, input, authorized };
};

const secretOf = (world, desired) => world.secrets.get(secretIdOf(desired));
const deletes = (world) => world.calls.filter(({ options }) => options.method === "DELETE");
const isSecretUrl = (url) => url.startsWith(secretApi);

describe("the PR's settings container", () => {
  function pair() {
    const { world, desired, sibling, input, lease } = drained();
    world.deploy(desired, "settings");
    world.deploy(sibling, "settings");
    const id = secretIdOf(desired, "settings");
    const key = previewStateKey(desired.environment_id, "PreviewEnvironmentSettingsSecret");
    const { generation, body } = world.objects.get(key);
    const settings = { ...input, secret: { ...input.secret, generation } };
    return { world, desired, sibling, input, settings, id, key, body, lease };
  }

  test("only the correct marker and version can remove it and neither database nor sibling changes", async () => {
    const { world, desired, sibling, input, settings, id } = pair();
    const before = structuredClone(world.secrets);
    assert.equal(await deleteDrainedSettingsSecret(input), false);
    assert.equal(await deleteDrainedDatabaseSecret(settings), false);
    assert.equal(await deleteDrainedSettingsSecret({ ...settings, purpose: "database" }), false);
    assert.deepEqual(deletes(world), []);
    assert.equal(await deleteDrainedSettingsSecret(settings), true);
    assert.equal(deletes(world).length, 1);
    before.delete(id);
    assert.deepEqual(world.secrets, before);
    assert.ok(secretOf(world, desired));
    assert.ok(world.secrets.has(secretIdOf(sibling,"settings")));
    assert.equal(world.calls.some(({ url }) => url.includes(":access")), false);
  });

  test("the idle reader requires the matching live settings container and an idle lease", async () => {
    const { world, settings, desired, lease, body, id } = pair();
    const read = () => readPreviewSettingsSecret({ desired, accessToken, request: world.request });
    assert.equal(await read(), undefined);
    world.objects.delete(lease);
    assert.equal(await read(), undefined);
    body.status = "created";
    assert.deepEqual(await read(), settings.secret);
    world.secrets.get(id).meta = secretFor(desired);
    assert.equal(await read(), undefined);
  });

  for (const [reason, change] of Object.entries({
    "lease changes": ({world,lease}) => world.putObject(lease, { token:"next-holder", expiresAt:Date.now()+60_000 }),
    "parent still has readers": ({body}) => { body.downstream.push("PreviewEnvironmentSettingsSecretAccessorApi"); },
    "a reader returns": ({world,id}) => { world.secrets.get(id).policy.bindings = [{ role: "roles/secretmanager.secretAccessor", members: ["serviceAccount:synthetic"] }]; },
    "another version exists": ({world,id,desired}) => { world.secrets.get(id).versions.push(versionFor(desired,"2","settings")); },
    "point read differs": ({world,id}) => { world.secrets.get(id).numbered.get("1").etag = '"changed"'; },
    "marker replaced by the database": ({world,key,desired}) => world.putObject(key, world.objects.get(previewDatabaseSecretStateKey(desired.environment_id)).body),
  })) {
    test(`no settings deletion if ${reason} during authorization`, async () => {
      const fixture = pair();
      let attempts = 0;
      const result = await deleteDrainedSettingsSecret({ ...fixture.settings, authorize: async () => {
        attempts++;
        change(fixture);
        return true;
      } });
      assert.equal(attempts, 1);
      assert.equal(result, false);
      assert.deepEqual(deletes(fixture.world), []);
    });
  }
});

describe("deleteDrainedDatabaseSecret", () => {
  test("deletes only the PR's drained secret under its recorded etag", async () => {
    const { world, desired, sibling, input, authorized } = drained();
    assert.equal(await deleteDrainedDatabaseSecret(input), true);
    assert.equal(secretOf(world, desired), undefined);
    assert.ok(secretOf(world, sibling), "the same-head sibling's secret stays");
    assert.equal(authorized.length, 1);

    const [deletion] = deletes(world);
    assert.equal(deletes(world).length, 1);
    assert.equal(deletion.url, `${secretUrl(desired)}?${new URLSearchParams({ etag })}`);
    assert.equal(deletion.options.body, undefined);
    assert.equal(deletion.options.redirect, "error");
    assert.equal(deletion.options.headers.Authorization, `Bearer ${accessToken}`);
    assert.equal(deletion.options.headers["Content-Type"], undefined);

    for (const { url, options } of world.calls) {
      assert.doesNotMatch(url, /:access/);
      assert.equal(options.redirect, "error");
      if (isSecretUrl(url)) assert.ok(url.startsWith(secretUrl(desired)), "reads only the PR's own secret");
      if (options.method !== "DELETE") assert.equal(options.method, "GET");
    }
    // The last request confirms the container is gone.
    const last = world.calls.at(-1);
    assert.equal(last.url, secretUrl(desired));
    assert.equal(last.options.method, "GET");
  });

  test("checks the container, both version views and the policy before and after authorization", async () => {
    const { world, desired, input, authorized } = drained();
    assert.equal(await deleteDrainedDatabaseSecret(input), true);
    const secretCalls = (calls) =>
      calls.filter(({ url }) => isSecretUrl(url)).map(({ url, options }) => `${options.method} ${url.slice(secretUrl(desired).length)}`);
    const pass = ["GET ", "GET /versions?pageSize=2", "GET /versions/1", "GET :getIamPolicy?options.requestedPolicyVersion=3"];
    assert.deepEqual(secretCalls(world.calls.slice(0, authorized[0])), pass);
    assert.deepEqual(secretCalls(world.calls.slice(authorized[0])), [
      ...pass,
      `DELETE ?${new URLSearchParams({ etag })}`,
      "GET ",
    ]);
  });

  test("rejects invalid input without a request or authorization", async () => {
    const cases = [
      () => undefined,
      (input) => ({ ...input, url: "https://example.invalid" }),
      (input) => ({ ...input, get policyEtag() { throw new Error("never read"); } }),
      (input) => ({ ...input, version: { ...input.version, [Symbol("extra")]: 1 } }),
      (input) => ({ ...input, secret: { ...input.secret, [Symbol("extra")]: 1 } }),
      (input) => ({ ...input, desired: { ...input.desired, environment_id: "other" } }),
      (input) => ({ ...input, desired: { ...input.desired, resources: { ...input.desired.resources, project: "elsewhere" } } }),
      (input) => ({ ...input, secret: undefined }),
      (input) => ({ ...input, secret: { ...input.secret, extra: "x" } }),
      (input) => ({ ...input, secret: { createTime, etag } }),
      (input) => ({ ...input, secret: { ...input.secret, generation: 101 } }),
      (input) => ({ ...input, secret: { ...input.secret, createTime: "yesterday" } }),
      (input) => ({ ...input, secret: { ...input.secret, etag: "" } }),
      (input) => ({ ...input, version: { ...input.version, version: "2" } }),
      (input) => ({ ...input, version: { ...input.version, version: 1 } }),
      (input) => ({ ...input, version: { ...input.version, state: "ENABLED" } }),
      (input) => ({ ...input, version: { version: "1", etag: versionEtag } }),
      (input) => ({ ...input, policyEtag: "not base64!" }),
      (input) => ({ ...input, policyEtag: undefined }),
      (input) => ({ ...input, accessToken: "" }),
      (input) => ({ ...input, accessToken: "bad token\n" }),
      (input) => ({ ...input, request: undefined }),
      (input) => ({ ...input, authorize: true }),
    ];
    for (const edit of cases) {
      const { world, input, authorized } = drained();
      assert.equal(await deleteDrainedDatabaseSecret(edit(input)), false);
      assert.equal(world.calls.length, 0);
      assert.equal(authorized.length, 0);
    }
  });

  test("copies the target and expectations before its first await", async () => {
    const { world, desired, sibling, input } = drained();
    const pending = deleteDrainedDatabaseSecret(input);
    input.desired = sibling;
    input.secret.etag = '"other"';
    input.version.etag = '"other"';
    input.policyEtag = "AAAA";
    input.authorize = async () => false;
    assert.equal(await pending, true);
    assert.equal(secretOf(world, desired), undefined);
    assert.ok(secretOf(world, sibling));
  });

  test("requires a literal true from authorize", async () => {
    for (const answer of [false, "true", 1, {}, undefined]) {
      const { world, input } = drained();
      assert.equal(await deleteDrainedDatabaseSecret({ ...input, authorize: async () => answer }), false);
      assert.equal(deletes(world).length, 0);
    }
    const { world, input } = drained();
    assert.equal(await deleteDrainedDatabaseSecret({ ...input, authorize: async () => { throw new Error("no"); } }), false);
    assert.equal(deletes(world).length, 0);
    const sync = drained();
    assert.equal(await deleteDrainedDatabaseSecret({ ...sync.input, authorize: () => true }), true);
  });

  describe("refuses drift before authorization", () => {
    const drifts = {
      "another state generation": ({ world, desired, key }) =>
        world.putObject(key, structuredClone(world.objects.get(key).body)),
      "another secret etag": ({ world, desired, key }) => {
        secretOf(world, desired).meta.etag = '"moved"';
        world.objects.get(key).body.attr.etag = '"moved"';
      },
      "a recreated secret": ({ world, desired, key }) => {
        secretOf(world, desired).meta.createTime = "2026-12-02T00:00:00Z";
        world.objects.get(key).body.attr.createTime = "2026-12-02T00:00:00Z";
      },
      "a missing secret": ({ world, desired }) => world.secrets.delete(secretIdOf(desired)),
      "a second version": ({ world, desired }) => {
        secretOf(world, desired).versions.push(versionFor(desired, "2"));
      },
      "a disabled version": ({ world, desired }) => {
        secretOf(world, desired).versions[0].state = "DISABLED";
      },
      "numbered metadata that differs from the listing": ({ world, desired }) => {
        secretOf(world, desired).numbered.get("1").etag = '"numbered"';
      },
      "missing numbered metadata": ({ world, desired }) => secretOf(world, desired).numbered.clear(),
      "a version carrying a payload": ({ world, desired }) => {
        secretOf(world, desired).numbered.get("1").payload = { data: "c3R1Yg==" };
      },
      "a remaining grant": ({ world, desired }) => {
        secretOf(world, desired).policy.bindings = [
          { role: "roles/secretmanager.secretAccessor", members: ["serviceAccount:stub@example.invalid"] },
        ];
      },
      "a binding with no member": ({ world, desired }) => {
        secretOf(world, desired).policy.bindings = [{ role: "roles/secretmanager.secretAccessor", members: [] }];
      },
      "another policy etag": ({ world, desired }) => (secretOf(world, desired).policy.etag = "BwYAAAAAAAE="),
      "an unknown policy field": ({ world, desired }) => (secretOf(world, desired).policy.auditConfigs = []),
      "an unknown policy version": ({ world, desired }) => (secretOf(world, desired).policy.version = 2),
      "a malformed deploy lease": ({ world, lease }) => world.putObject(lease, { holder: "stub", expiresAt: 9e15 }),
      "an idle stage": ({ world, lease }) => world.objects.delete(lease),
      "a lapsed lease": ({ world, lease }) => world.putObject(lease, {token: "stub", expiresAt: Date.now()}),
      "a migrated lease": ({ world, lease }) => world.putObject(lease, {token: "migrated:dynamodb", expiresAt: 9e15}),
      "an absent marker": ({ world, key }) => world.objects.delete(key),
      "a settled row": ({ world, key }) => { world.objects.get(key).body.status = "created"; },
      "a non-leaf secret": ({ world, key }) => { world.objects.get(key).body.downstream = ["access"]; },
      "an adoption marker": ({ world, key }) => { world.objects.get(key).body.adopting = true; },
    };
    for (const [name, drift] of Object.entries(drifts)) {
      test(name, async () => {
        const context = drained();
        drift(context);
        assert.equal(await deleteDrainedDatabaseSecret(context.input), false);
        assert.equal(context.authorized.length, 0);
        assert.equal(deletes(context.world).length, 0);
      });
    }

    test("accepts an empty policy with an explicit empty bindings list or no version", async () => {
      for (const policy of [{ etag: policyEtag }, { version: 3, etag: policyEtag, bindings: [] }]) {
        const context = drained();
        secretOf(context.world, context.desired).policy = policy;
        assert.equal(await deleteDrainedDatabaseSecret(context.input), true);
      }
    });
  });

  describe("refuses changes made during authorization", () => {
    const changes = {
      "a grant added": ({ world, desired }) => {
        const policy = secretOf(world, desired).policy;
        policy.bindings = [{ role: "roles/secretmanager.secretAccessor", members: ["serviceAccount:stub@example.invalid"] }];
        policy.etag = "BwYAAAAAAAI=";
      },
      "a grant added under the same etag": ({ world, desired }) => {
        secretOf(world, desired).policy.bindings = [
          { role: "roles/secretmanager.secretViewer", members: ["serviceAccount:stub@example.invalid"] },
        ];
      },
      "a version added": ({ world, desired }) => secretOf(world, desired).versions.push(versionFor(desired, "2")),
      "the secret updated": ({ world, desired, key }) => {
        secretOf(world, desired).meta.etag = '"moved"';
        world.objects.get(key).body.attr.etag = '"moved"';
      },
      "the lease released": ({ world, lease }) => world.objects.delete(lease),
      "a new lease owner": ({ world, lease }) => world.putObject(lease, { token: "another", expiresAt: 9e15 }),
      "the state row rewritten": ({ world, key }) =>
        world.putObject(key, structuredClone(world.objects.get(key).body)),
    };
    for (const [name, change] of Object.entries(changes)) {
      test(name, async () => {
        const context = drained();
        const input = {
          ...context.input,
          authorize: async () => {
            change(context);
            return true;
          },
        };
        assert.equal(await deleteDrainedDatabaseSecret(input), false);
        assert.equal(deletes(context.world).length, 0);
        assert.ok(secretOf(context.world, context.desired));
      });
    }
  });

  describe("trusts only a confirmed deletion", () => {
    test("accepts an empty successful answer only when the container then reads missing", async () => {
      for (const removed of [false, true]) {
        const { world, input, desired } = drained();
        world.replies.push({ method: "DELETE", matches: () => true, reply: () => {
          if (removed) world.secrets.delete(secretIdOf(desired));
          return new Response(null, {status: 200});
        }});
        assert.equal(await deleteDrainedDatabaseSecret(input), removed);
        assert.equal(deletes(world).length,1);
        assert.equal(world.calls.at(-1).options.method,"GET");
      }
    });
    const deleteReplies = {
      "a lost reply": () => { throw new TypeError("socket hang up"); },
      "a reply with content": () => Response.json({ name: "deleted" }),
      "only whitespace": () => new Response(" ", { status: 200 }),
      "a failed precondition": () => Response.json({ error: { code: 400, status: "FAILED_PRECONDITION" } }, { status: 400 }),
      "an aborted call": () => Response.json({ error: { code: 409, status: "ABORTED" } }, { status: 409 }),
      "not found": () => notFound(),
      "a server error": () => Response.json({ error: { code: 503 } }, { status: 503 }),
      "a redirect": () => new Response(null, { status: 302, headers: { Location: "https://example.invalid/" } }),
      "an oversized reply": () => new Response(`{"a":"${"x".repeat(2 * 1024 * 1024)}"}`, { status: 200 }),
      "not a Response": () => ({ status: 200, json: async () => ({}) }),
    };
    for (const [name, reply] of Object.entries(deleteReplies)) {
      test(name, async () => {
        const { world, input } = drained();
        world.replies.push({ method: "DELETE", matches: () => true, reply });
        assert.equal(await deleteDrainedDatabaseSecret(input), false);
        assert.equal(deletes(world).length, 1, "no retry");
        assert.equal(world.calls.at(-1).options.method, "DELETE", "no follow-up repair or read");
      });
    }

    const afterReplies = {
      "the container still present": (desired) => () => Response.json(secretFor(desired)),
      "a 404 without NOT_FOUND": () => () => Response.json({ error: { code: 404 } }, { status: 404 }),
      "a permission error": () => () => Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } }, { status: 403 }),
      "a lost read": () => () => { throw new TypeError("reset"); },
    };
    for (const [name, makeReply] of Object.entries(afterReplies)) {
      test(`after deletion: ${name}`, async () => {
        const { world, desired, input } = drained();
        let deleted = false;
        world.hooks.push((url, options) => { if (options.method === "DELETE") deleted = true; });
        world.replies.push({
          method: "GET",
          matches: (url) => deleted && url.href === secretUrl(desired),
          reply: makeReply(desired),
        });
        assert.equal(await deleteDrainedDatabaseSecret(input), false);
        assert.equal(deletes(world).length, 1);
      });
    }
  });

  test("never throws, even when request throws synchronously", async () => {
    const { input } = drained();
    const result = await deleteDrainedDatabaseSecret({ ...input, request: () => { throw new Error(accessToken); } });
    assert.equal(result, false);
  });

  test("returns a plain boolean with no provider text", async () => {
    const { world, input } = drained();
    world.replies.push({
      method: "DELETE",
      matches: () => true,
      reply: () => Response.json({ error: { code: 500, message: `leak ${accessToken}` } }, { status: 500 }),
    });
    const result = await deleteDrainedDatabaseSecret(input);
    assert.equal(result, false);
    assert.equal(typeof result, "boolean");
  });
});
