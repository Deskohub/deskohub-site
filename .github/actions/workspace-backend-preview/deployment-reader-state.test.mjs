import assert from "node:assert/strict";
import { test } from "node:test";
import { heldDeploymentReaderState, readDeploymentReaderState } from "./deployment-reader-state.mjs";
import {
  deployReaders,
  deploymentNames,
  readerRow,
  readerStateWorld,
  readersOf,
  sampleDeploymentId,
  siblingDeploymentId,
} from "./deployment-reader-state.test-utils.mjs";
import { desiredFor } from "./secret-container.test-utils.mjs";

const phases = ["empty", "services", "frontend"];
const read = (sample) => readDeploymentReaderState(sample.input);
const held = (sample) => heldDeploymentReaderState(sample.input);
const absentReaders = (phase) => ["api", "worker", "frontend"].filter((reader) => !readersOf(phase).includes(reader));
const listed = (sample) => new Set(sample.world.calls.filter(({ url }) => url.includes("/o?")).map(({ url }) => new URL(url).searchParams.get("prefix")));

for (const phase of phases) {
  test(`the ${phase} phase reports exactly its settled reader grant generations`, async () => {
    const sample = readerStateWorld({ phase });
    const answer = await read(sample);
    assert.deepEqual(answer, sample.expected());
    assert.equal(Object.getPrototypeOf(answer), Object.prototype);
    if (phase === "empty") assert.deepEqual(answer, {});
    // Every reader key is listed, present or required absent, and nothing else of the stage.
    const prefixes = listed(sample);
    for (const reader of ["api", "worker", "frontend"]) assert.ok(prefixes.has(sample.keyOf(reader)), reader);
    assert.deepEqual([...prefixes].filter((prefix) => !prefix.split("/").at(-1).startsWith("PreviewRecord")), [sample.lease]);
    assert.ok(sample.world.calls.every(({ url, options }) =>
      url.startsWith("https://storage.googleapis.com/") && options.method === "GET" && options.body === undefined));
  });

  test(`the ${phase} phase reads only under no lease, the held variant only under the same held lease`, async () => {
    const sample = readerStateWorld({ phase });
    const expected = sample.expected();
    assert.equal(await held(sample), undefined);
    sample.putLease();
    assert.equal(await read(sample), undefined);
    assert.deepEqual(await held(sample), expected);
    sample.putLease("local", Date.now() - 1);
    assert.deepEqual(await read(sample), expected);
    assert.equal(await held(sample), undefined);
    sample.putLease("migrated:dynamodb");
    assert.equal(await held(sample), undefined);
  });

  test(`the ${phase} phase requires every reader it does not grant to be absent`, async () => {
    for (const reader of absentReaders(phase)) {
      const sample = readerStateWorld({ phase });
      const names = deploymentNames(sample.desired, sample.input.deploymentId);
      sample.world.putObject(sample.keyOf(reader), readerRow(sample.desired, names, reader, []));
      assert.equal(await read(sample), undefined, reader);
    }
    for (const reader of readersOf(phase)) {
      const sample = readerStateWorld({ phase });
      sample.world.objects.delete(sample.keys[reader]);
      assert.equal(await read(sample), undefined, reader);
    }
  });

  test(`an unknown listing never reads as an absent ${phase} reader`, async () => {
    for (const respond of [
      () => Response.json({ error: { code: 500 } }, { status: 500 }),
      () => Response.json({ items: [], nextPageToken: "more" }),
      () => Response.json({ items: {} }),
      () => Response.json({ items: [{ generation: "7" }] }),
      () => Promise.reject(new Error("synthetic")),
      () => { throw new Error("synthetic"); },
      () => Response.redirect("https://elsewhere.invalid/"),
    ]) {
      for (const reader of ["api", "worker", "frontend"]) {
        const sample = readerStateWorld({ phase });
        const { request } = sample.input;
        const key = sample.keyOf(reader);
        sample.input.request = (url, init) =>
          new URL(url).searchParams.get("prefix") === key ? respond() : request(url, init);
        assert.equal(await read(sample), undefined, `${reader} ${respond}`);
      }
    }
  });

  test(`a moving stage or lease during the ${phase} reads is doubt`, async () => {
    // Each move happens right after the first request for its reader, so
    // that reader was already observed before the state moved.
    const rewrite = (reader) => (x) => x.world.putObject(x.keys[reader], structuredClone(x.rowOf(reader)));
    const idle = [
      ["api", (x) => x.putLease()],
      ["frontend", (x) => x.world.putObject(x.keyOf("frontend"), readerRow(x.desired, x.names, "frontend", []))],
      ...readersOf(phase).flatMap((reader) => [
        [reader, rewrite(reader)],
        [reader, (x) => x.world.objects.delete(x.keys[reader])],
      ]),
    ];
    const leased = [
      ["api", (x) => x.putLease("another")],
      ["api", (x) => x.putLease("local", Date.now() - 1)],
      ["api", (x) => x.world.objects.delete(x.lease)],
      ...readersOf(phase).map((reader) => [reader, rewrite(reader)]),
    ];
    for (const [variant, moves, setup] of [[read, idle, () => {}], [held, leased, (x) => x.putLease()]]) {
      for (const [trigger, move] of moves) {
        const sample = readerStateWorld({ phase });
        setup(sample);
        let moved = false;
        sample.world.hooks.push((url) => {
          if (!moved && url.href.includes(sample.names.logicalIds[trigger])) {
            moved = true;
            move(sample);
          }
        });
        assert.equal(await variant(sample), undefined, `${trigger} ${move}`);
        assert.ok(moved);
      }
    }
    // A renewed lease with the same token is the same holder.
    const sample = readerStateWorld({ phase });
    sample.putLease();
    sample.world.hooks.push((url) => {
      if (url.searchParams.get("prefix")?.split("/").at(-1).startsWith("PreviewRecord") && sample.world.objects.get(sample.lease).body.expiresAt < Date.now() + 100_000) {
        sample.putLease("local", Date.now() + 120_000);
      }
    });
    assert.deepEqual(await held(sample), sample.expected());
  });

  test(`a sibling, retired or new deployment cannot stand in for the ${phase} readers`, async () => {
    // A sibling deployment's own rows sit beside ours without counting.
    const beside = readerStateWorld({ phase });
    deployReaders(beside.world, beside.desired, siblingDeploymentId, "frontend");
    assert.deepEqual(await read(beside), beside.expected());

    // Another deployment or PR reads its own keys, which hold no grant
    // here. A new deployment starts from the empty phase.
    for (const edit of [(x) => (x.input.deploymentId = siblingDeploymentId), (x) => (x.input.desired = desiredFor(18))]) {
      const sample = readerStateWorld({ phase });
      edit(sample);
      assert.deepEqual(await read(sample), phase === "empty" ? {} : undefined, String(edit));
      sample.input.phase = "services";
      assert.equal(await read(sample), undefined, String(edit));
    }
    const other = readerStateWorld({ phase });
    other.input.phase = phase === "frontend" ? "services" : "frontend";
    assert.equal(await read(other), undefined);

    // A sibling's grant copied under our key, or retired rows of our own.
    for (const reader of readersOf(phase)) {
      for (const edit of [
        (x) => {
          const sibling = deploymentNames(x.desired, siblingDeploymentId);
          const row = readerRow(x.desired, sibling, reader, x.rowOf(reader).downstream);
          Object.assign(row, { fqn: x.names.logicalIds[reader], logicalId: x.names.logicalIds[reader] });
          x.world.putObject(x.keys[reader], row);
        },
        (x) => (x.rowOf(reader).status = "deleting"),
        (x) => (x.rowOf(reader).status = "replaced"),
        (x) => (x.rowOf(reader).status = "creating"),
      ]) {
        const sample = readerStateWorld({ phase });
        edit(sample);
        assert.equal(await read(sample), undefined, `${reader} ${edit}`);
      }
    }
  });
}

test("every grant may name the sandbox by its ID or number, but all must name it alike", async () => {
  for (const phase of ["services", "frontend"]) {
    for (const parent of ["deskohub-workspace-sandbox", "759037106024"]) {
      const sample = readerStateWorld({ phase, parent });
      assert.deepEqual(await read(sample), sample.expected(), `${phase} ${parent}`);
    }
    const sample = readerStateWorld({ phase });
    const other = sample.rowOf("worker").props.name.replace("759037106024", "deskohub-workspace-sandbox");
    sample.rowOf("worker").props.name = other;
    sample.rowOf("worker").attr.name = other;
    assert.equal(await read(sample), undefined, phase);
  }
});

test("only the exact accessor grant of each reader on this secret is accepted", async () => {
  const edits = {
    "props and attributes differ": (row) => (row.attr.name = row.attr.name.replace("759037106024", "deskohub-workspace-sandbox")),
    "a project grant": (row) => Object.assign(row.props, { kind: "project", name: "deskohub-workspace-sandbox" }) && Object.assign(row.attr, row.props),
    "an alternate secret name": (row) => { row.props.name += "-copy"; row.attr.name += "-copy"; },
    "the database secret": (row) => { row.props.name = row.props.name.replace(/-runtime-.*/, "-database"); row.attr.name = row.props.name; },
    "a foreign project": (row) => { row.props.name = row.props.name.replace("759037106024", "123"); row.attr.name = row.props.name; },
    "a version": (row) => { row.props.name += "/versions/1"; row.attr.name = row.props.name; },
    "another PR's secret": (row) => { row.props.name = deploymentNames(desiredFor(18), sampleDeploymentId).name; row.attr.name = row.props.name; },
    "another role": (row) => { row.props.role = "roles/secretmanager.admin"; row.attr.role = row.props.role; },
    "a public member": (row) => { row.props.member = "allUsers"; row.attr.member = "allUsers"; },
    "a condition": (row) => { row.props.condition = {}; row.attr.condition = {}; },
    "an extra attribute": (row) => (row.attr.etag = "BwY="),
    "missing props": (row) => delete row.props,
    "bindings": (row) => (row.bindings = [{}]),
    "an adoption marker": (row) => (row.adopting = true),
    "a namespace": (row) => (row.namespace = "nested"),
    "another type": (row) => (row.resourceType = "GCP.IAM.Policy"),
    "another fqn": (row) => (row.fqn = `Nested/${row.fqn}`),
    "an unknown status": (row) => (row.status = "pending"),
    "missing downstream": (row) => delete row.downstream,
    "an extra dependent": (row) => row.downstream.push("PreviewEnvironmentDatabaseSecret"),
  };
  for (const phase of ["services", "frontend"]) {
    for (const reader of readersOf(phase)) {
      for (const [label, edit] of Object.entries(edits)) {
        const sample = readerStateWorld({ phase });
        edit(sample.rowOf(reader));
        assert.equal(await read(sample), undefined, `${phase} ${reader}: ${label}`);
      }
    }
  }
});

test("members are exactly each reader's own account and the deployment's own principal", async () => {
  for (const [label, edit] of Object.entries({
    "swapped runtimes": (x) => {
      const api = x.rowOf("api").props.member;
      for (const reader of ["api", "worker"]) {
        const member = reader === "api" ? x.rowOf("worker").props.member : api;
        x.rowOf(reader).props.member = member;
        x.rowOf(reader).attr.member = member;
      }
    },
    "the frontend invoker": (x) => {
      const member = `serviceAccount:${x.desired.resources.service_accounts["frontend-invoker"]}`;
      Object.assign(x.rowOf("frontend").props, { member });
      Object.assign(x.rowOf("frontend").attr, { member });
    },
    "a sibling deployment principal": (x) => {
      const { principal } = deploymentNames(x.desired, siblingDeploymentId);
      Object.assign(x.rowOf("frontend").props, { member: principal });
      Object.assign(x.rowOf("frontend").attr, { member: principal });
    },
    "the pool's whole principal set": (x) => {
      const member = x.names.principal.replace("principal://", "principalSet://").replace(/\/subject\/.*/, "/*");
      Object.assign(x.rowOf("frontend").props, { member });
      Object.assign(x.rowOf("frontend").attr, { member });
    },
  })) {
    const sample = readerStateWorld({ phase: "frontend" });
    edit(sample);
    assert.equal(await read(sample), undefined, label);
  }
});

test("only the frontend grant depends on both runtime grants, as declared", async () => {
  for (const [label, phase, edit] of [
    ["services runtimes with a dependent", "services", (x) => x.rowOf("api").downstream.push(x.names.logicalIds.frontend)],
    ["a frontend runtime without its dependent", "frontend", (x) => x.rowOf("worker").downstream.pop()],
    ["a duplicate dependent", "frontend", (x) => x.rowOf("api").downstream.push(x.names.logicalIds.frontend)],
    ["a frontend with a dependent", "frontend", (x) => x.rowOf("frontend").downstream.push(x.names.logicalIds.api)],
    ["a sibling's frontend as dependent", "frontend", (x) => (x.rowOf("api").downstream = [deploymentNames(x.desired, siblingDeploymentId).logicalIds.frontend])],
    ["a dependent that is not a list", "frontend", (x) => (x.rowOf("api").downstream = { 0: x.names.logicalIds.frontend })],
  ]) {
    const sample = readerStateWorld({ phase });
    edit(sample);
    assert.equal(await read(sample), undefined, label);
  }
});

test("a listing that names one reader key twice is doubt", async () => {
  const sample = readerStateWorld({ phase: "services" });
  const { request } = sample.input;
  sample.input.request = async (url, init) => {
    const response = await request(url, init);
    if (new URL(url).searchParams.get("prefix") !== sample.keys.api) return response;
    const body = await response.json();
    return Response.json({ items: [...body.items, ...body.items] });
  };
  assert.equal(await read(sample), undefined);
});

test("invalid or drifting input never reaches the bucket and never throws", async () => {
  const sample = readerStateWorld({ phase: "frontend" });
  const getter = { ...sample.input };
  Object.defineProperty(getter, "phase", { enumerable: true, get: () => "frontend" });
  const inherited = Object.assign(Object.create({ phase: "frontend" }), sample.input);
  delete inherited.phase;
  const hidden = { ...sample.input };
  Object.defineProperty(hidden, "secretId", { value: "x", enumerable: false });
  let index = 0;
  for (const input of [
    undefined, null, [], "frontend", getter, inherited, hidden,
    Object.assign(Object.create(null), sample.input),
    { ...sample.input, now: () => 0 },
    { ...sample.input, phase: undefined },
    { ...sample.input, phase: "other" },
    { ...sample.input, phase: ["frontend"] },
    { ...sample.input, deploymentId: "" },
    { ...sample.input, deploymentId: "../latest" },
    { ...sample.input, deploymentId: 17 },
    { ...sample.input, desired: { ...sample.desired, pr_number: 18 } },
    { ...sample.input, accessToken: "" },
    { ...sample.input, request: undefined },
    (({ phase, ...rest }) => rest)(sample.input),
  ]) {
    assert.equal(await read({ input }), undefined, String(index++));
    assert.equal(await held({ input }), undefined);
  }
  assert.deepEqual(sample.world.calls, []);
});

test("the input is copied once, so later changes to it do not change the answer", async () => {
  const sample = readerStateWorld({ phase: "frontend" });
  const pending = read(sample);
  sample.input.phase = "empty";
  sample.input.deploymentId = siblingDeploymentId;
  assert.deepEqual(await pending, readerStateWorld({ phase: "frontend" }).expected());
});
