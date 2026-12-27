import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { verifyChangedRevisions } from "./changed-revisions.mjs";
import { headOf, moveOrder, region, revisionAt, revisionsPath, rolloutResources, servicesPath, commitLabel } from "./changed-revisions.test-utils.mjs";
import { accessToken, desiredFor, digest, parent, roles as allRoles, sha } from "./cloud-run.test-utils.mjs";

const first = headOf("1");
const second = headOf("2");
const incoming = sha("3");
const desired = desiredFor(1, incoming);
const applicationSettingsVariable = "WORKSPACE_PREVIEW_APPLICATION_SETTINGS";
const service = (role) => desired.resources.services[role];
const tagOf = (head) => `c-${head.head_sha.slice(0, 16)}`;
const revisionName = (role, head) => `${parent}/services/${service(role)}/revisions/${service(role)}-${tagOf(head)}`;

const scenario = ({ history = [first], through = null, roles = allRoles, pageSize, extra = {} } = {}) => {
  const resources = rolloutResources({ history, incoming: { ...headOf("3") }, through, roles });
  const cloudRun = region({
    services: [...resources.services, ...(extra.services ?? [])],
    revisions: [...resources.revisions, ...(extra.revisions ?? [])],
    pageSize,
  });
  const verify = (overrides = {}) =>
    verifyChangedRevisions({ desired, accessToken, request: cloudRun.request, history, through, roles, ...overrides });
  return { ...cloudRun, verify };
};

/** Change one stored body or listed item and expect a refusal. */
const refusesWhen = async (change, options) => {
  const cloudRun = scenario(options);
  change(cloudRun);
  assert.equal(await cloudRun.verify(), false);
};

const readsOf = (entries) => entries.map(([role, head]) => `${service(role)}-${tagOf(head)}`).sort();

describe("verifyChangedRevisions", () => {
  describe("one push", () => {
    test("accepts the untouched first head with list reads only", async () => {
      const cloudRun = scenario();
      assert.equal(await cloudRun.verify(), true);
      assert.deepEqual(cloudRun.reads(), []);
    });

    for (const [index, through] of moveOrder.entries()) {
      test(`accepts services moved through ${through} and reads each superseded revision`, async () => {
        const cloudRun = scenario({ through });
        assert.equal(await cloudRun.verify(), true);
        assert.deepEqual(cloudRun.reads(), readsOf(moveOrder.slice(0, index + 1).map((role) => [role, first])));
      });
    }

    test("sends only bounded, non-redirecting GET requests to Cloud Run", async () => {
      const cloudRun = scenario({ through: "api" });
      assert.equal(await cloudRun.verify(), true);
      for (const { url, init } of cloudRun.calls) {
        assert.equal(url.origin, "https://run.googleapis.com");
        assert.equal(init.method ?? "GET", "GET");
        assert.equal(init.redirect, "error");
        assert.ok(init.signal instanceof AbortSignal);
        assert.equal(init.body, undefined);
      }
    });
  });

  describe("a second push", () => {
    test("reads every superseded head when no service moved", async () => {
      const cloudRun = scenario({ history: [first, second] });
      assert.equal(await cloudRun.verify(), true);
      assert.deepEqual(cloudRun.reads(), readsOf(allRoles.map((role) => [role, first])));
    });

    test("accepts mixed services and reads both heads of the moved ones", async () => {
      const cloudRun = scenario({ history: [first, second], through: "scheduler-worker" });
      assert.equal(await cloudRun.verify(), true);
      assert.deepEqual(cloudRun.reads(), readsOf([
        ["tasks-worker", first], ["tasks-worker", second],
        ["scheduler-worker", first], ["scheduler-worker", second],
        ["api", first],
      ]));
    });

    test("accepts fully moved services", async () => {
      const cloudRun = scenario({ history: [first, second], through: "api" });
      assert.equal(await cloudRun.verify(), true);
      assert.equal(cloudRun.reads().length, 6);
    });

    test("refuses an incoming revision on a service that has not moved yet", async () => {
      const resources = rolloutResources({ history: [first, second], incoming: headOf("3"), through: "api" });
      const cloudRun = scenario({ history: [first, second], through: "tasks-worker" });
      const early = resources.revisions.find((revision) => revision.name.includes(`${service("api")}/revisions/${service("api")}-c-3`));
      cloudRun.lists.revisions.push({ name: early.name, labels: early.labels });
      assert.equal(await cloudRun.verify(), false);
    });

    test("refuses a moved service missing its incoming revision", () =>
      refusesWhen(({ lists }) => {
        lists.revisions = lists.revisions.filter(({ name }) => !name.endsWith(`${service("tasks-worker")}-c-${"3".repeat(16)}`));
      }, { history: [first, second], through: "tasks-worker" }));

    test("refuses a missing historical revision", () =>
      refusesWhen(({ lists }) => {
        lists.revisions = lists.revisions.filter(({ name }) => name !== revisionName("api", first));
      }, { history: [first, second] }));

    test("refuses a superseded revision Cloud Run no longer finds", () =>
      refusesWhen(({ bodies }) => bodies.delete(revisionName("api", first)), { history: [first, second] }));
  });

  describe("teardown", () => {
    test("accepts an empty region once every role is removed", async () => {
      const cloudRun = scenario({ history: [first, second], through: "api", roles: [] });
      assert.equal(await cloudRun.verify(), true);
      assert.deepEqual(cloudRun.reads(), []);
    });

    test("accepts the surviving subset and reads only its superseded revisions", async () => {
      const cloudRun = scenario({ history: [first, second], through: "api", roles: ["api"] });
      assert.equal(await cloudRun.verify(), true);
      assert.deepEqual(cloudRun.reads(), readsOf([["api", first], ["api", second]]));
    });

    test("refuses any revision left behind by a removed role", async () => {
      const cloudRun = scenario({
        history: [first, second], through: "api", roles: ["api"],
        extra: { revisions: [revisionAt(1, "tasks-worker", first)] },
      });
      assert.equal(await cloudRun.verify(), false);
    });

    test("refuses a removed role's service still listed", async () => {
      const cloudRun = scenario({ history: [first], through: "api", roles: [] });
      cloudRun.lists.services.push({
        name: `${parent}/services/${service("api")}`,
        labels: { ...desired.resources.labels, [commitLabel]: incoming },
      });
      assert.equal(await cloudRun.verify(), false);
    });

    for (const through of [null, "tasks-worker", "scheduler-worker"]) {
      test(`refuses removed roles before the api moved (through ${through})`, async () => {
        const cloudRun = scenario({ through, roles: ["api", "tasks-worker"] });
        assert.equal(await cloudRun.verify(), false);
        assert.equal(cloudRun.calls.length, 0);
      });
    }
  });

  describe("other PRs", () => {
    test("ignores another PR's revisions at the same heads", async () => {
      const siblings = rolloutResources({ pr: 12, history: [first, second], incoming: headOf("3"), through: "api" });
      const cloudRun = scenario({ history: [first, second], through: "scheduler-worker", extra: siblings, pageSize: 3 });
      assert.equal(await cloudRun.verify(), true);
      assert.ok(cloudRun.reads().every((name) => name.startsWith(desired.environment_id + "-")));
    });
  });

  describe("retained revision drift", () => {
    const options = { history: [first, second] };
    const body = (bodies) => bodies.get(revisionName("tasks-worker", first));
    const env = (revision, name) => revision.containers[0].env.find((item) => item.name === name);
    const drifts = {
      "a newer callback": (revision) => {
        env(revision, "WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256").value = second.callback_origin_digest;
      },
      "another deployment": (revision) => { env(revision, "WORKSPACE_PREVIEW_DEPLOYMENT_ID").value = "dpl_other"; },
      "another image digest": (revision) => { revision.containers[0].image = revision.containers[0].image.replace(/@.*/, `@${digest("f")}`); },
      "another image repository": (revision) => { revision.containers[0].image = `europe-west1-docker.pkg.dev/x/y/z@${first.image_digest}`; },
      "a second container": (revision) => { revision.containers.push(structuredClone(revision.containers[0])); },
      "another Neon branch": (revision) => { env(revision, "WORKSPACE_PREVIEW_NEON_BRANCH_ID").value = "br-other"; },
      "another writer endpoint": (revision) => { env(revision, "WORKSPACE_PREVIEW_DATABASE_ENDPOINT").value = "f".repeat(64); },
      "another database secret version": (revision) => { env(revision, "DATABASE_URL").valueSource.secretKeyRef.version = "2"; },
      "another branch tag": (revision) => { env(revision, "WORKSPACE_PREVIEW_BRANCH_TAG").value = "b-000000000000"; },
      "another role": (revision) => { env(revision, "WORKSPACE_SERVICE_ROLE").value = "api"; },
      "another runtime account": (revision) => { revision.serviceAccount = desired.resources.service_accounts.api; },
      "a foreign secret": (revision) => {
        revision.containers[0].env.push({ name: "X", valueSource: { secretKeyRef: { secret: "workspace-nightly-signing", version: "1" } } });
      },
      "missing application settings secret": (revision) => {
        revision.containers[0].env = revision.containers[0].env.filter(({ name }) => name !== applicationSettingsVariable);
      },
      "another application settings secret version": (revision) => {
        env(revision, applicationSettingsVariable).valueSource.secretKeyRef.version = "2";
      },
      "an alternate variable pointing to the PR settings secret": (revision) => {
        revision.containers[0].env.push({
          name: "ALT_SETTINGS",
          valueSource: { secretKeyRef: { secret: `${desired.environment_id}-settings`, version: "1" } },
        });
      },
      "a literal individual override": (revision) => {
        revision.containers[0].env.push({ name: "BETTER_AUTH_SECRETS", value: "1:stub" });
      },
      "a secret individual override": (revision) => {
        revision.containers[0].env.push({
          name: "CHECKOUT_PAY_STATE_KEYS",
          valueSource: { secretKeyRef: { secret: `${desired.environment_id}-other`, version: "1" } },
        });
      },
      "an accounting snapshot key prefix override": (revision) => {
        revision.containers[0].env.push({ name: "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_1", value: "stub-key" });
      },
      "a volume": (revision) => { revision.volumes = [{ name: "data", emptyDir: {} }]; },
      "a deletion": (revision) => { revision.deleteTime = "2026-12-01T00:00:00Z"; },
      "an expiry": (revision) => { revision.expireTime = "2026-12-01T00:00:00Z"; },
      "another commit label": (revision) => { revision.labels[commitLabel] = second.head_sha; },
      "another commit binding": (revision) => { env(revision, "WORKSPACE_PREVIEW_COMMIT_SHA").value = second.head_sha; },
      "missing ownership labels": (revision) => { delete revision.labels["deskohub-preview-pr"]; },
      "another name": (revision) => { revision.name = revision.name.replace("-c-", "-d-"); },
      "another service": (revision) => { revision.service = service("api"); },
    };
    for (const [label, drift] of Object.entries(drifts)) {
      test(`refuses a superseded revision with ${label}`, () => refusesWhen(({ bodies }) => drift(body(bodies)), options));
    }

    test("enforces application settings and forbids individual overrides on every role's retained revision", async () => {
      const overrides = [
        "BETTER_AUTH_SECRETS",
        "CHECKOUT_PAY_STATE_KEYS",
        "RESERVATION_ACCESS_TOKEN_SECRET",
        "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID",
        "ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_PREVIEW_2026",
        "WORKSPACE_PUBLIC_ORIGIN",
        "IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID",
      ];
      for (const role of allRoles) {
        for (const name of overrides) {
          for (const entry of [
            { name, value: "stub-override" },
            { name, valueSource: { secretKeyRef: { secret: `${desired.environment_id}-other`, version: "1" } } },
          ]) {
            await refusesWhen(({ bodies }) => {
              bodies.get(revisionName(role, first)).containers[0].env.push(entry);
            }, options);
          }
        }
      }
      // Scheduler-worker retained revision must never carry WORKSPACE_PREVIEW_APPLICATION_SETTINGS.
      await refusesWhen(({ bodies }) => {
        bodies.get(revisionName("scheduler-worker", first)).containers[0].env.push({
          name: applicationSettingsVariable,
          valueSource: { secretKeyRef: { secret: `${desired.environment_id}-settings`, version: "1" } },
        });
      }, options);
      // API retained revision must carry WORKSPACE_PREVIEW_APPLICATION_SETTINGS at version 1.
      await refusesWhen(({ bodies }) => {
        const rev = bodies.get(revisionName("api", first));
        rev.containers[0].env = rev.containers[0].env.filter(({ name }) => name !== applicationSettingsVariable);
      }, options);
    });

    test("refuses a provider error, a redirect and a malformed body", async () => {
      for (const failure of [
        () => new Response("{}", { status: 500 }),
        () => new Response(null, { status: 302, headers: { location: "https://example.invalid" } }),
        () => new Response("not json", { status: 200 }),
        () => new Response("[]", { status: 200 }),
      ]) {
        const cloudRun = scenario(options);
        const path = `/v2/${revisionName("api", first)}`;
        const request = (input, init) =>
          new URL(String(input)).pathname === path ? failure() : cloudRun.request(input, init);
        assert.equal(await cloudRun.verify({ request }), false);
      }
    });
  });

  describe("listing", () => {
    test("refuses a listed revision whose commit label names another head", () =>
      refusesWhen(({ lists }) => {
        const item = lists.revisions.find(({ name }) => name === revisionName("api", second));
        item.labels[commitLabel] = first.head_sha;
      }, { history: [first, second] }));

    test("refuses an unexpected revision of the PR", async () => {
      const cloudRun = scenario();
      cloudRun.lists.revisions.push({
        name: `${parent}/services/${service("api")}/revisions/${service("api")}-00001-abc`,
        labels: { ...desired.resources.labels, [commitLabel]: first.head_sha },
      });
      assert.equal(await cloudRun.verify(), false);
    });

    test("refuses a foreign resource claiming the PR's labels", async () => {
      const cloudRun = scenario();
      cloudRun.lists.services.push({ name: `${parent}/services/workspace-intruder`, labels: { ...desired.resources.labels } });
      assert.equal(await cloudRun.verify(), false);
    });

    test("refuses a resource named for the PR without its labels", async () => {
      const cloudRun = scenario();
      cloudRun.lists.revisions.push({ name: `${parent}/services/${service("api")}/revisions/${service("api")}-c-${"9".repeat(16)}` });
      assert.equal(await cloudRun.verify(), false);
    });

    test("refuses a malformed list item and an unreadable list", async () => {
      for (const path of [servicesPath, revisionsPath]) {
        const malformed = scenario();
        const items = path === servicesPath ? malformed.lists.services : malformed.lists.revisions;
        items.push({ name: 42 });
        assert.equal(await malformed.verify(), false);

        const unreadable = scenario();
        const request = (input, init) =>
          new URL(String(input)).pathname === path ? new Response("{}", { status: 503 }) : unreadable.request(input, init);
        assert.equal(await unreadable.verify({ request }), false);
      }
    });

    test("reads every page and refuses a conflict on the last one", async () => {
      const cloudRun = scenario({ history: [first, second], through: "scheduler-worker", pageSize: 1 });
      cloudRun.lists.revisions.push({
        name: `${parent}/services/${service("tasks-worker")}/revisions/${service("tasks-worker")}-c-${"9".repeat(16)}`,
        labels: { ...desired.resources.labels, [commitLabel]: sha("9") },
      });
      assert.equal(await cloudRun.verify(), false);
      const pages = cloudRun.calls.filter(({ url }) => url.pathname === revisionsPath).length;
      assert.equal(pages, cloudRun.lists.revisions.length);
    });

    test("refuses the same resource repeated across pages", async () => {
      const cloudRun = scenario({ pageSize: 1 });
      cloudRun.lists.services.push(structuredClone(cloudRun.lists.services[0]));
      assert.equal(await cloudRun.verify(), false);
    });
  });

  describe("inputs", () => {
    const collisions = {
      "a repeated head": [first, headOf("1", { deployment_id: "dpl_again" })],
      "the incoming head": [first, headOf("3")],
      "a colliding revision tag": [first, headOf("2", { head_sha: `${"1".repeat(16)}${"2".repeat(24)}`, deployment_id: "dpl_tag" })],
      "a repeated deployment": [first, headOf("2", { deployment_id: first.deployment_id })],
      "another Neon branch": [first, headOf("2", { database_branch_id: "br-other" })],
      "another writer endpoint": [first, headOf("2", { writer_endpoint: "f".repeat(64) })],
    };
    for (const [label, history] of Object.entries(collisions)) {
      test(`refuses history with ${label} without any request`, async () => {
        const cloudRun = scenario({ history: [first, second] });
        assert.equal(await cloudRun.verify({ history }), false);
        assert.equal(cloudRun.calls.length, 0);
      });
    }

    const accessor = () => {
      const record = { ...first };
      Object.defineProperty(record, "head_sha", { enumerable: true, get: () => first.head_sha });
      return record;
    };
    const sparse = () => {
      const history = [first, second];
      delete history[0];
      return history;
    };
    const extraProperty = () => Object.assign([first], { extra: true });
    const invalid = {
      "a non-canonical desired": { desired: { ...desired, environment_id: "wp-000000-1" } },
      "a desired with an extra field": { desired: { ...desired, extra: true } },
      "a malformed token": { accessToken: "bad token" },
      "a missing transport": { request: undefined },
      "an empty history": { history: [] },
      "a non-array history": { history: { 0: first, length: 1 } },
      "a sparse history": { history: sparse() },
      "a history with an extra property": { history: extraProperty() },
      "a record with an extra key": { history: [{ ...first, extra: "x" }] },
      "a record with an undefined value": { history: [{ ...first, writer_endpoint: undefined }] },
      "a record with an accessor": { history: [accessor()] },
      "an uppercase SHA": { history: [{ ...first, head_sha: "A".repeat(40) }] },
      "a malformed digest": { history: [{ ...first, image_digest: "sha256:abc" }] },
      "a malformed deployment": { history: [{ ...first, deployment_id: "deployment" }] },
      "a malformed Neon branch": { history: [{ ...first, database_branch_id: "main" }] },
      "an uppercase writer endpoint": { history: [{ ...first, writer_endpoint: "E".repeat(64) }] },
      "a coercible writer endpoint": { history: [{ ...first, writer_endpoint: { toString: () => "e".repeat(64) } }] },
      "an unknown selector": { through: "worker" },
      "a capitalised selector": { through: "API" },
      "an undefined selector": { through: undefined },
      "a boxed selector": { through: new String("api") },
      "an unknown role": { roles: ["api", "tasks-worker", "worker"] },
      "a repeated role": { roles: ["api", "api", "tasks-worker"] },
      "too few roles": { roles: ["api", "tasks-worker"] },
      "a sparse roles array": { roles: Object.assign(new Array(3), { 1: "api", 2: "tasks-worker" }) },
      "non-array roles": { roles: "api" },
    };
    for (const [label, overrides] of Object.entries(invalid)) {
      test(`refuses ${label} without any request`, async () => {
        const cloudRun = scenario();
        assert.equal(await cloudRun.verify(overrides), false);
        assert.equal(cloudRun.calls.length, 0);
      });
    }

    test("refuses a missing options object and a throwing transport", async () => {
      assert.equal(await verifyChangedRevisions(), false);
      assert.equal(await verifyChangedRevisions(null), false);
      const cloudRun = scenario({ through: "api" });
      assert.equal(await cloudRun.verify({ request: () => { throw new Error("offline"); } }), false);
    });

    test("accepts the roles in any order", async () => {
      const cloudRun = scenario();
      assert.equal(await cloudRun.verify({ roles: ["scheduler-worker", "api", "tasks-worker"] }), true);
    });
  });
});
