import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { deleteDrainedDatabaseSecret, deleteDrainedDeploymentSecret } from "./secret-deletion.mjs";
import {
  accessToken,
  createTime,
  deletes,
  drainedDeployment,
  environmentStack,
  etag,
  notFound,
  otherDeploymentId,
  policyEtag,
  recordNames,
  rowFor,
  secretApi,
  secretFor,
  secretOf,
  stack,
  versionEtag,
  versionFor,
} from "./deployment-secret-deletion.test-utils.mjs";

const isSecretUrl = (url) => url.startsWith(secretApi);
const decoded = (url) => decodeURIComponent(url);

describe("deleteDrainedDeploymentSecret", () => {
  test("deletes only the PR's drained deployment secret under its recorded etag", async () => {
    const { world, names, siblingNames, currentNames, input, authorized } = drainedDeployment();
    assert.equal(await deleteDrainedDeploymentSecret(input), true);
    assert.equal(secretOf(world, names), undefined);
    assert.ok(secretOf(world, siblingNames), "the same-head sibling PR's secret stays");
    assert.ok(secretOf(world, currentNames), "the PR's other deployment's secret stays");
    assert.equal(authorized.length, 1);

    const [deletion] = deletes(world);
    assert.equal(deletes(world).length, 1);
    assert.equal(deletion.url, `${names.url}?${new URLSearchParams({ etag })}`);
    assert.equal(deletion.options.body, undefined);
    assert.equal(deletion.options.redirect, "error");
    assert.equal(deletion.options.headers.Authorization, `Bearer ${accessToken}`);

    for (const { url, options } of world.calls) {
      assert.doesNotMatch(url, /:access/);
      assert.equal(options.redirect, "error");
      if (isSecretUrl(url)) assert.ok(url.startsWith(names.url), "reads only the deployment's own secret");
      else assert.doesNotMatch(decoded(url), new RegExp(`${environmentStack}/`), "never reads the environment stack");
      if (options.method !== "DELETE") assert.equal(options.method, "GET");
    }
    const last = world.calls.at(-1);
    assert.equal(last.url, names.url);
    assert.equal(last.options.method, "GET");
  });

  test("checks the container, both version views and the policy before and after authorization", async () => {
    const { world, names, input, authorized } = drainedDeployment();
    assert.equal(await deleteDrainedDeploymentSecret(input), true);
    const secretCalls = (calls) =>
      calls.filter(({ url }) => isSecretUrl(url)).map(({ url, options }) => `${options.method} ${url.slice(names.url.length)}`);
    const pass = ["GET ", "GET /versions?pageSize=2", "GET /versions/1", "GET :getIamPolicy?options.requestedPolicyVersion=3"];
    assert.deepEqual(secretCalls(world.calls.slice(0, authorized[0])), pass);
    assert.deepEqual(secretCalls(world.calls.slice(authorized[0])), [
      ...pass,
      "GET ",
      `DELETE ?${new URLSearchParams({ etag })}`,
      "GET ",
    ]);
    // Each pass lists every reader key of the deployment, absent.
    const readerListings = world.calls.filter(({ url }) => /PreviewRecord(Api|Worker|Frontend)/.test(decoded(url)));
    assert.ok(readerListings.length >= 6);
    assert.ok(readerListings.every(({ url }) => !decoded(url).includes("alt=media")));
  });

  test("consults the executing store after the final provider read, before deleting", async () => {
    for (const result of [false, undefined, "true", new Error("unavailable")]) {
      const { world, input, authorized } = drainedDeployment();
      let checked = false;
      const owned = async () => {
        checked = world.calls.filter(({url}) => url.includes(":getIamPolicy")).length === 2;
        if (result instanceof Error) throw result;
        return result;
      };
      assert.equal(await deleteDrainedDeploymentSecret({...input, owned}), false);
      assert.equal(authorized.length, 1);
      assert.equal(checked, true);
      assert.deepEqual(deletes(world), []);
    }
  });

  test("rejects invalid input without a request or authorization", async () => {
    const cases = [
      () => undefined,
      (input) => ({...input, owned: undefined}),
      (input) => ({...input, owned: true}),
      () => null,
      (input) => Object.assign(Object.create(null), input),
      (input) => ({ ...input, url: "https://example.invalid" }),
      (input) => {
        const { deploymentId, ...rest } = input;
        return rest;
      },
      (input) => ({ ...input, get deploymentId() { return otherDeploymentId; } }),
      (input) => ({ ...input, get policyEtag() { throw new Error("never read"); } }),
      (input) => new Proxy(input, { get: (target, key) => (key === "deploymentId" ? otherDeploymentId : target[key]) }),
      (input) => ({ ...input, deploymentId: "" }),
      (input) => ({ ...input, deploymentId: "../latest" }),
      (input) => ({ ...input, deploymentId: ["dpl_syntheticRetired17"] }),
      (input) => ({ ...input, deploymentId: { toString: () => "dpl_syntheticRetired17" } }),
      (input) => ({ ...input, secretId: recordNames(input.desired, input.deploymentId).secretId }),
      (input) => ({ ...input, phase: "empty" }),
      (input) => ({ ...input, version: { ...input.version, [Symbol("extra")]: 1 } }),
      (input) => ({ ...input, secret: { ...input.secret, get etag() { return etag; } } }),
      (input) => ({ ...input, desired: { ...input.desired, environment_id: "other" } }),
      (input) => ({ ...input, desired: desiredPreviewEnvironment({ repository_id: 4242, pr_number: 17, head_sha: "a".repeat(40), head_ref: "x" }) }),
      (input) => ({ ...input, desired: { ...input.desired, resources: { ...input.desired.resources, project: "elsewhere" } } }),
      (input) => ({ ...input, secret: undefined }),
      (input) => ({ ...input, secret: { ...input.secret, extra: "x" } }),
      (input) => ({ ...input, secret: { createTime, etag } }),
      (input) => ({ ...input, secret: { ...input.secret, generation: 101 } }),
      (input) => ({ ...input, secret: { ...input.secret, createTime: "yesterday" } }),
      (input) => ({ ...input, secret: { ...input.secret, etag: "" } }),
      (input) => ({ ...input, version: { ...input.version, version: "2" } }),
      (input) => ({ ...input, version: { ...input.version, version: 1 } }),
      (input) => ({ ...input, version: { version: "1", etag: versionEtag } }),
      (input) => ({ ...input, policyEtag: "not base64!" }),
      (input) => ({ ...input, accessToken: "bad token\n" }),
      (input) => ({ ...input, request: undefined }),
      (input) => ({ ...input, authorize: true }),
    ];
    for (const edit of cases) {
      const { world, input, authorized } = drainedDeployment();
      assert.equal(await deleteDrainedDeploymentSecret(edit(input)), false, String(edit));
      assert.equal(world.calls.length, 0, String(edit));
      assert.equal(authorized.length, 0);
    }
  });

  test("a database removal cannot consume a deployment request or supply its own deletion target", async () => {
    const { world, input } = drainedDeployment();
    assert.equal(await deleteDrainedDatabaseSecret(input), false);
    const { deploymentId, ...database } = input;
    assert.equal(await deleteDrainedDeploymentSecret(database), false);
    for (const extra of [
      { marker: () => input.secret }, { confirm: () => true }, { scope: { url: "https://example.invalid/" } },
    ]) {
      assert.equal(await deleteDrainedDatabaseSecret({ ...database, ...extra }), false);
      assert.equal(await deleteDrainedDeploymentSecret({ ...database, deploymentId, ...extra }), false);
    }
    assert.deepEqual(world.calls, []);
  });

  test("copies the target and expectations before its first await", async () => {
    const { world, names, currentNames, input } = drainedDeployment();
    const pending = deleteDrainedDeploymentSecret(input);
    input.deploymentId = otherDeploymentId;
    input.secret.etag = '"other"';
    input.version.etag = '"other"';
    input.policyEtag = "AAAA";
    input.authorize = async () => false;
    assert.equal(await pending, true);
    assert.equal(secretOf(world, names), undefined);
    assert.ok(secretOf(world, currentNames));
  });

  test("requires a literal true from authorize", async () => {
    for (const answer of [false, "true", 1, {}, undefined, Promise.resolve(false)]) {
      const { world, input } = drainedDeployment();
      assert.equal(await deleteDrainedDeploymentSecret({ ...input, authorize: async () => answer }), false);
      assert.equal(deletes(world).length, 0);
    }
    const { world, input } = drainedDeployment();
    assert.equal(await deleteDrainedDeploymentSecret({ ...input, authorize: async () => { throw new Error("no"); } }), false);
    assert.equal(deletes(world).length, 0);
    const sync = drainedDeployment();
    assert.equal(await deleteDrainedDeploymentSecret({ ...sync.input, authorize: () => true }), true);
  });

  test("targets the PR's other deployment only when named, and never the environment's database secret", async () => {
    const context = drainedDeployment();
    const { world, desired, names, currentNames, input } = context;
    const current = world.objects.get(currentNames.key);
    assert.equal(await deleteDrainedDeploymentSecret({
      ...input,
      deploymentId: otherDeploymentId,
      secret: { ...input.secret, generation: current.generation },
    }), true);
    assert.equal(secretOf(world, currentNames), undefined);
    assert.ok(secretOf(world, names));
    assert.ok(world.calls.every(({ url }) => !url.includes(`${desired.environment_id}-database`)));
  });

  describe("refuses drift before authorization", () => {
    const drifts = {
      "another state generation": ({ world, names }) =>
        world.putObject(names.key, structuredClone(world.objects.get(names.key).body)),
      "another secret etag": ({ world, names }) => {
        secretOf(world, names).meta.etag = '"moved"';
        world.objects.get(names.key).body.attr.etag = '"moved"';
      },
      "a recreated secret": ({ world, names }) => {
        secretOf(world, names).meta.createTime = "2026-12-02T00:00:00Z";
        world.objects.get(names.key).body.attr.createTime = "2026-12-02T00:00:00Z";
      },
      "a missing secret": ({ world, names }) => world.secrets.delete(names.secretId),
      "an environment stack label": ({ world, names }) => {
        secretOf(world, names).meta.labels["alchemy-stack"] = environmentStack.toLowerCase();
      },
      "a sibling stage label": ({ world, names, sibling }) => {
        secretOf(world, names).meta.labels["alchemy-stage"] = sibling.environment_id;
      },
      "another deployment's logical ID label": ({ world, names, currentNames }) => {
        secretOf(world, names).meta.labels["alchemy-id"] = currentNames.logicalId.toLowerCase();
      },
      "an extra label": ({ world, names }) => { secretOf(world, names).meta.labels.owner = "stub"; },
      "an unknown secret field": ({ world, names }) => { secretOf(world, names).meta.rotation = {}; },
      "a secret named under another ID": ({ world, names, currentNames }) => {
        secretOf(world, names).meta.name = currentNames.name;
      },
      "a row naming another secret": ({ world, names, currentNames }) => {
        const { body } = world.objects.get(names.key);
        body.attr.name = currentNames.name;
      },
      "a row for the environment stack's database secret": ({ world, names, desired }) => {
        const { body } = world.objects.get(names.key);
        body.props.secretId = `${desired.environment_id}-database`;
      },
      "a second version": ({ world, names }) => { secretOf(world, names).versions.push(versionFor(names, "2")); },
      "a disabled version": ({ world, names }) => { secretOf(world, names).versions[0].state = "DISABLED"; },
      "a version without a client checksum": ({ world, names }) => {
        delete secretOf(world, names).versions[0].clientSpecifiedPayloadChecksum;
      },
      "numbered metadata that differs from the listing": ({ world, names }) => {
        secretOf(world, names).numbered.get("1").etag = '"numbered"';
      },
      "missing numbered metadata": ({ world, names }) => secretOf(world, names).numbered.clear(),
      "a version carrying a payload": ({ world, names }) => {
        secretOf(world, names).numbered.get("1").payload = { data: "c3R1Yg==" };
      },
      "a remaining service grant": ({ world, names }) => {
        secretOf(world, names).policy.bindings = [
          { role: "roles/secretmanager.secretAccessor", members: ["serviceAccount:stub@example.invalid"] },
        ];
      },
      "another policy etag": ({ world, names }) => (secretOf(world, names).policy.etag = "BwYAAAAAAAE="),
      "an unknown policy field": ({ world, names }) => (secretOf(world, names).policy.auditConfigs = []),
      "a malformed lease": ({ world, lease }) => world.putObject(lease, { holder: "stub", expiresAt: 9e15 }),
      "an idle record stack": ({ world, lease }) => world.objects.delete(lease),
      "a lapsed lease": ({ putLease }) => putLease("stub", Date.now()),
      "a migrated lease": ({ putLease }) => putLease("migrated:dynamodb", 9e15),
      "only an environment stack lease": ({ world, lease, desired }) => {
        world.objects.delete(lease);
        world.putObject(`${environmentStack}/${desired.environment_id}/__lease__.json`, { token: "synthetic-owner", expiresAt: 9e15 });
      },
      "an absent marker": ({ world, names }) => world.objects.delete(names.key),
      "a marker moved into the environment stack": ({ world, names }) => {
        const row = world.objects.get(names.key);
        world.objects.delete(names.key);
        world.objects.set(names.key.replace(/^[^/]+/, environmentStack), row);
      },
      "a settled row": ({ world, names }) => { world.objects.get(names.key).body.status = "created"; },
      "an updating row": ({ world, names }) => { world.objects.get(names.key).body.status = "updating"; },
      "a row with a downstream reader": ({ world, names }) => {
        world.objects.get(names.key).body.downstream = [`PreviewRecordApi${names.logicalId.slice(13)}`];
      },
      "an adoption marker": ({ world, names }) => { world.objects.get(names.key).body.adopting = true; },
      "remaining service reader rows": ({ addReaders }) => addReaders("services"),
      "a remaining frontend reader row": ({ addReaders, world }) => {
        const keys = addReaders("frontend");
        world.objects.delete(keys.api);
        world.objects.delete(keys.worker);
      },
      "an empty object at a reader key": ({ world, desired, names }) => {
        world.putObject(`${stack}/${desired.environment_id}/PreviewRecordWorker${names.logicalId.slice(13)}.json`, {});
      },
    };
    for (const [name, drift] of Object.entries(drifts)) {
      test(name, async () => {
        const context = drainedDeployment();
        drift(context);
        assert.equal(await deleteDrainedDeploymentSecret(context.input), false);
        assert.equal(context.authorized.length, 0);
        assert.equal(deletes(context.world).length, 0);
      });
    }

    test("accepts an empty policy with an explicit empty bindings list or no version", async () => {
      for (const policy of [{ etag: policyEtag }, { version: 3, etag: policyEtag, bindings: [] }]) {
        const context = drainedDeployment();
        secretOf(context.world, context.names).policy = policy;
        assert.equal(await deleteDrainedDeploymentSecret(context.input), true);
      }
    });

    test("accepts the sandbox named by project ID in the row and the live secret", async () => {
      const context = drainedDeployment();
      const byId = `projects/deskohub-workspace-sandbox/secrets/${context.names.secretId}`;
      context.world.objects.get(context.names.key).body.attr.name = byId;
      secretOf(context.world, context.names).meta.name = byId;
      assert.equal(await deleteDrainedDeploymentSecret(context.input), true);
    });
  });

  describe("refuses changes made during authorization", () => {
    const changes = {
      "a grant added": ({ world, names }) => {
        const policy = secretOf(world, names).policy;
        policy.bindings = [{ role: "roles/secretmanager.secretAccessor", members: ["serviceAccount:stub@example.invalid"] }];
        policy.etag = "BwYAAAAAAAI=";
      },
      "a grant added under the same etag": ({ world, names }) => {
        secretOf(world, names).policy.bindings = [
          { role: "roles/secretmanager.secretViewer", members: ["serviceAccount:stub@example.invalid"] },
        ];
      },
      "a version added": ({ world, names }) => secretOf(world, names).versions.push(versionFor(names, "2")),
      "the secret updated": ({ world, names }) => {
        secretOf(world, names).meta.etag = '"moved"';
        world.objects.get(names.key).body.attr.etag = '"moved"';
      },
      "a reader row recreated": ({ addReaders }) => addReaders("services"),
      "the lease released": ({ world, lease }) => world.objects.delete(lease),
      "a new lease holder": ({ putLease }) => putLease("another", 9e15),
      "the state row rewritten": ({ world, names }) =>
        world.putObject(names.key, structuredClone(world.objects.get(names.key).body)),
    };
    for (const [name, change] of Object.entries(changes)) {
      test(name, async () => {
        const context = drainedDeployment();
        const input = {
          ...context.input,
          authorize: async () => {
            change(context);
            return true;
          },
        };
        assert.equal(await deleteDrainedDeploymentSecret(input), false);
        assert.equal(deletes(context.world).length, 0);
        assert.ok(secretOf(context.world, context.names));
      });
    }

    test("a renewed lease under the same holder still counts", async () => {
      const context = drainedDeployment();
      const input = { ...context.input, authorize: async () => { context.putLease(); return true; } };
      assert.equal(await deleteDrainedDeploymentSecret(input), true);
    });

    test("a lease holder change between reads is refused", async () => {
      const context = drainedDeployment();
      let swapped = false;
      context.world.hooks.push((url) => {
        if (!swapped && url.href.includes(":getIamPolicy")) {
          swapped = true;
          context.putLease("intruder", 9e15);
        }
      });
      assert.equal(await deleteDrainedDeploymentSecret(context.input), false);
      assert.equal(deletes(context.world).length, 0);
    });
  });

  describe("trusts only a confirmed deletion", () => {
    test("accepts an empty successful answer only when the container then reads missing", async () => {
      for (const removed of [false, true]) {
        const { world, input, names } = drainedDeployment();
        world.replies.push({ method: "DELETE", matches: () => true, reply: () => {
          if (removed) world.secrets.delete(names.secretId);
          return new Response(null, { status: 200 });
        } });
        assert.equal(await deleteDrainedDeploymentSecret(input), removed);
        assert.equal(deletes(world).length, 1);
        assert.equal(world.calls.at(-1).options.method, "GET");
      }
    });
    const deleteReplies = {
      "a lost reply": () => { throw new TypeError("socket hang up"); },
      "a reply with content": () => Response.json({ name: "deleted" }),
      "a failed precondition": () => Response.json({ error: { code: 400, status: "FAILED_PRECONDITION" } }, { status: 400 }),
      "an aborted call": () => Response.json({ error: { code: 409, status: "ABORTED" } }, { status: 409 }),
      "not found": () => notFound(),
      "a server error": () => Response.json({ error: { code: 503 } }, { status: 503 }),
      "a redirect": () => new Response(null, { status: 302, headers: { Location: "https://example.invalid/" } }),
      "not a Response": () => ({ status: 200, json: async () => ({}) }),
    };
    for (const [name, reply] of Object.entries(deleteReplies)) {
      test(name, async () => {
        const { world, input } = drainedDeployment();
        world.replies.push({ method: "DELETE", matches: () => true, reply });
        assert.equal(await deleteDrainedDeploymentSecret(input), false);
        assert.equal(deletes(world).length, 1, "no retry");
        assert.equal(world.calls.at(-1).options.method, "DELETE", "no follow-up repair or read");
      });
    }

    const afterReplies = {
      "the container still present": (context) => () => Response.json(secretFor(context.desired, context.names)),
      "a 404 without NOT_FOUND": () => () => Response.json({ error: { code: 404 } }, { status: 404 }),
      "a permission error": () => () => Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } }, { status: 403 }),
      "a lost read": () => () => { throw new TypeError("reset"); },
    };
    for (const [name, makeReply] of Object.entries(afterReplies)) {
      test(`after deletion: ${name}`, async () => {
        const context = drainedDeployment();
        const { world, names, input } = context;
        let deleted = false;
        world.hooks.push((url, options) => { if (options.method === "DELETE") deleted = true; });
        world.replies.push({ method: "GET", matches: (url) => deleted && url.href === names.url, reply: makeReply(context) });
        assert.equal(await deleteDrainedDeploymentSecret(input), false);
        assert.equal(deletes(world).length, 1);
      });
    }
  });

  test("a row recorded for a same-head sibling PR never stands in", async () => {
    const context = drainedDeployment();
    const { world, names, siblingNames } = context;
    world.objects.set(names.key, { ...world.objects.get(names.key), body: rowFor(siblingNames) });
    assert.equal(await deleteDrainedDeploymentSecret(context.input), false);
    assert.equal(deletes(world).length, 0);
  });

  test("never throws, even when request throws synchronously", async () => {
    const { input } = drainedDeployment();
    const result = await deleteDrainedDeploymentSecret({ ...input, request: () => { throw new Error(accessToken); } });
    assert.equal(result, false);
  });

  test("returns a plain boolean with no provider text", async () => {
    const { world, input } = drainedDeployment();
    world.replies.push({
      method: "DELETE",
      matches: () => true,
      reply: () => Response.json({ error: { code: 500, message: `leak ${accessToken}` } }, { status: 500 }),
    });
    const result = await deleteDrainedDeploymentSecret(input);
    assert.equal(result, false);
    assert.equal(typeof result, "boolean");
  });
});
