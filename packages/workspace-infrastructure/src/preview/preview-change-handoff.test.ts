import { expect, test } from "bun:test";
import { previewAction } from "./preview-environment.test-utils";

const { drainedForChange, handoffFixture } = await import(
  new URL("./preview-change-handoff.test-utils.mjs", import.meta.url).href
);
const { handoffPreviewApproval, verifyPreviewChange } = await previewAction(
  "preview-change-handoff"
);
const { inspectSupersededPreview } = await previewAction(
  "preview-change-controller"
);

test("preserves the original quiet deployment before replacing only its reviewed row", async () => {
  const current = await drainedForChange();
  const { options, readOnly, changes, ledger, journal, approvals } =
    handoffFixture(current);
  const rows = structuredClone(current.mock.storage.objects);
  const committed = {
    state: "change-approved",
    environment_id: current.desired.environment_id,
    head_sha: current.desired.version.head_sha,
  };
  expect((await verifyPreviewChange(readOnly)).state).toBe("unknown");
  expect(await handoffPreviewApproval(options)).toEqual(committed);
  expect(approvals.length).toBeGreaterThan(1);
  expect(changes).toEqual(["journal", "ledger"]);
  const entry = JSON.parse(new TextDecoder().decode(journal.live.bytes));
  expect(entry).toMatchObject({
    ...current.decision.approval,
    previous_head_sha: current.approval.head_sha,
    previous_deployment_id: current.approval.vercel_deployment_id,
    approval_generation: current.ledger.generation,
  });
  expect(entry.previous_digest).toMatch(/^[a-f0-9]{64}$/);
  expect(entry.writer_endpoint).toMatch(/^[a-f0-9]{64}$/);
  expect(entry.previous_image_digest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(JSON.stringify(entry)).not.toMatch(
    /https:|vercel\.app|postgres:|synthetic-|stub-/
  );
  expect(JSON.parse(ledger.live().bytes).approvals).toEqual([
    current.ledger.approvals[0],
    current.decision.approval,
  ]);
  expect(await verifyPreviewChange(readOnly)).toEqual(committed);
  expect((await handoffPreviewApproval(options)).state).toBe("unknown");
  expect((await inspectSupersededPreview(options)).state).toBe("unknown");
  expect(changes).toEqual(["journal", "ledger"]);
  expect(current.mock.storage.objects).toEqual(rows);
}, 90000);

test("nothing is recorded while any earlier publisher is still enabled", async () => {
  const { options, changes, journal, approvals } = handoffFixture(
    await drainedForChange({ queueCount: 4 })
  );
  expect(await handoffPreviewApproval(options)).toEqual({
    state: "wait",
    reason: "enqueue-grants-remain",
  });
  expect(journal.live).toBeUndefined();
  expect(approvals).toHaveLength(0);
  expect(changes).toEqual([]);
}, 60000);

test("only the verified pair and a currently authorized caller can exchange approvals", async () => {
  const current = await drainedForChange();
  const { pr, previous, mock } = current;
  const { queueName } = await previewAction("queue.test-utils");
  const queue = queueName(previous, "workspace-paid-fulfillment");
  for (const kind of [
    "no-writer",
    "shared",
    "reader",
    "missing",
    "stale",
    "wrong-ref",
    "truthy",
    "wrong-stop",
    "lost-lease",
    "pending",
    "after-journal",
    "late-authority",
    "late-pending",
    "late-lease",
  ]) {
    const { options, ledger, changes, hooks, readOnly, journal } =
      handoffFixture(current);
    const original = structuredClone(ledger.live());
    const ref = pr.head.ref;
    const lease = { ...current.run.lease };
    const args = { ...options };
    let allowed = true;
    const late = [
      "after-journal",
      "late-authority",
      "late-pending",
      "late-lease",
    ].includes(kind);
    if (kind === "no-writer") args.approvalWriterToken = undefined;
    if (kind === "shared") args.approvalWriterToken = options.changeAccessToken;
    if (kind === "reader") args.changeAccessToken = options.sandboxAccessToken;
    if (kind === "missing") args.authorizeHandoff = undefined;
    if (kind === "stale") args.output += "-changed";
    if (kind === "wrong-ref") pr.head.ref += "x";
    if (kind === "truthy") hooks.authorize = () => 1;
    if (kind === "wrong-stop") args.verifyPublishersStopped = () => 1;
    if (kind === "lost-lease") current.run.lease.run_id = "99";
    if (kind === "pending")
      mock.sandbox.queues.tasks.set(queue, { tasks: [{}] });
    if (late) {
      hooks.authorize = () => allowed;
      hooks.journal = (_: URL, init: RequestInit) => {
        if (init.method !== "POST") return;
        if (kind === "after-journal") allowed = false;
        if (kind === "late-pending")
          mock.sandbox.queues.tasks.set(queue, { tasks: [{}] });
        if (kind === "late-lease") current.run.lease.run_id = "99";
      };
      let writerRechecking = false;
      hooks.during = (url: URL) => {
        if (
          kind === "late-authority" &&
          writerRechecking &&
          url.pathname.endsWith("/approvals")
        )
          allowed = false;
      };
      if (kind === "late-authority") {
        const base = options.request;
        args.request = async (url: string, init: RequestInit) => {
          if (
            new Headers(init.headers).get("authorization") ===
            `Bearer ${options.approvalWriterToken}`
          )
            writerRechecking = true;
          return base(url, init);
        };
      }
    }
    try {
      const answer = await handoffPreviewApproval(args);
      expect([kind, answer.state === "change-approved"]).toEqual([kind, false]);
      expect([kind, changes]).toEqual([kind, late ? ["journal"] : []]);
      expect(ledger.live()).toEqual(original);
      if (!late) expect(journal.live).toBeUndefined();
    } finally {
      mock.sandbox.queues.tasks.delete(queue);
      Object.assign(current.run.lease, lease);
      pr.head.ref = ref;
    }
    expect((await verifyPreviewChange(readOnly)).state).toBe("unknown");
    if (late) {
      expect((await handoffPreviewApproval(options)).state).toBe("unknown");
      expect(changes).toEqual(["journal"]);
    }
  }
}, 90000);

test("ambiguous uploads never replay and only a fully recorded ledger swap verifies", async () => {
  const current = await drainedForChange();
  const committed = {
    state: "change-approved",
    environment_id: current.desired.environment_id,
    head_sha: current.desired.version.head_sha,
  };
  for (const kind of [
    "journal",
    "approval",
    "conflict",
    "stale-proof",
    "sibling",
  ]) {
    const { ledgerHooks, hooks, options, ledger, journal, readOnly, changes } =
      handoffFixture(current);
    const original = ledger.live().bytes;
    const onWrite = (_url: URL, init: RequestInit) => {
      if (init.method === "POST" && kind === "journal") throw new Error("lost");
      if (init.method === "POST" && kind === "stale-proof")
        journal.softDeleted.push("99");
      if (init.method === "POST" && kind === "sibling") ledger.put(original);
    };
    hooks.journal = onWrite;
    if (kind === "approval")
      hooks.after = () => {
        throw new Error("lost");
      };
    if (kind === "conflict")
      ledgerHooks.upload = () => new Response(null, { status: 412 });
    expect((await handoffPreviewApproval(options)).state).toBe("unknown");
    if (kind === "approval") {
      expect(await verifyPreviewChange(readOnly)).toEqual(committed);
    } else {
      expect((await verifyPreviewChange(readOnly)).state).toBe("unknown");
      expect(ledger.live().bytes).toBe(original);
    }
    expect((await handoffPreviewApproval(options)).state).toBe("unknown");
    expect(changes).toEqual(
      ["approval", "conflict"].includes(kind)
        ? ["journal", "ledger"]
        : ["journal"]
    );
  }
}, 90000);

test("the receipt alone cannot establish that the matching deployment is still quiet", async () => {
  const current = await drainedForChange();
  const { options, readOnly, ledger, journal, changes } =
    handoffFixture(current);
  const proof = await handoffPreviewApproval(options);
  expect(proof.state).toBe("change-approved");
  const original = journal.live.bytes;
  const entry = JSON.parse(new TextDecoder().decode(original));
  for (const [field, value] of [
    ["writer_endpoint", "b".repeat(64)],
    ["previous_digest", "0".repeat(64)],
    ["previous_image_digest", `sha256:${"b".repeat(64)}`],
    ["controller_sha", "b".repeat(40)],
    ["approval_generation", "29900"],
    ["build_generation", "39900"],
    ["run_id", "7654"],
    ["previous_head_sha", "f".repeat(40)],
    ["previous_deployment_id", "dpl_other"],
    ["observed_at", "2026-01-21T13:21:58.000Z"],
  ] as const) {
    journal.live.bytes = new TextEncoder().encode(
      JSON.stringify({ ...entry, [field]: value })
    );
    expect([field, (await verifyPreviewChange(readOnly)).state]).toEqual([
      field,
      "unknown",
    ]);
  }
  journal.live.bytes = original;
  const copy = ledger.live().bytes;
  const newer = JSON.parse(copy);
  newer.approvals[0].head_sha = "b".repeat(40);
  ledger.put(JSON.stringify(newer));
  expect(await verifyPreviewChange(readOnly)).toEqual(proof);
  ledger.put(copy);
  const old = ledger.live().bytes;
  const moved = JSON.parse(old);
  moved.approvals[1].vercel_deployment_id = "dpl_changed";
  ledger.put(JSON.stringify(moved));
  expect((await verifyPreviewChange(readOnly)).state).toBe("unknown");
  ledger.put(old);
  journal.softDeleted.push("88");
  expect((await verifyPreviewChange(readOnly)).state).toBe("unknown");
  expect(changes).toEqual(["journal", "ledger"]);
}, 90000);

test("rechecks the handoff decision after reading the pinned journal just before the ledger upload", async () => {
  const current = await drainedForChange();
  const { options, changes, hooks, ledger } = handoffFixture(current);
  const old = ledger.live().bytes;
  let writing = false;
  let authorized = true;
  const base = options.request;
  options.request = (url: string, init: RequestInit) => {
    if (
      new Headers(init.headers).get("authorization") ===
      `Bearer ${options.approvalWriterToken}`
    )
      writing = true;
    return base(url, init);
  };
  hooks.authorize = () => authorized;
  hooks.journal = (url: URL, init: RequestInit) => {
    if (
      writing &&
      init.method === "GET" &&
      url.searchParams.get("alt") === "media"
    )
      authorized = false;
  };
  const result = await handoffPreviewApproval(options);
  expect(authorized).toBe(false);
  expect(changes).toEqual(["journal"]);
  expect(ledger.live().bytes).toBe(old);
  expect(result.state).toBe("unknown");
}, 60000);

test("a later protected dispatch checks its own review after a lost approval reply", async () => {
  const { freshChangeReader } = await import(
    new URL("./preview-change-handoff.test-utils.mjs", import.meta.url).href
  );
  const scenario = handoffFixture(await drainedForChange());
  const { options, changes, hooks, readOnly } = scenario;
  hooks.after = () => {
    throw new Error("lost");
  };
  expect((await handoffPreviewApproval(options)).state).toBe("unknown");
  const later = await freshChangeReader(scenario);
  expect((await verifyPreviewChange(readOnly)).state).toBe("unknown");
  expect((await verifyPreviewChange(later.options)).state).toBe("unknown");
  later.review();
  expect((await verifyPreviewChange(later.options)).state).toBe(
    "change-approved"
  );
  expect(changes).toEqual(["journal", "ledger"]);
}, 60000);

test("the ledger writer cannot serve as the reader of a drain or a deployment", async () => {
  const { options, changes } = handoffFixture(await drainedForChange());
  for (const role of ["deploymentRequestToken", "receiptAccessToken"]) {
    let calls = 0;
    const result = await handoffPreviewApproval({
      ...options,
      [role]: options.approvalWriterToken,
      request() {
        calls++;
        throw new Error("unexpected request");
      },
    });
    expect(result.state).toBe("unknown");
    expect(calls).toBe(0);
    expect(changes).toEqual([]);
  }
}, 60000);

test("a recorded change cannot replace the approval after a late closure drain", async () => {
  const { drainReceiptKey } = await previewAction("drain-record");
  const current = await drainedForChange();
  const { options, hooks, changes, ledger } = handoffFixture(current);
  const old = ledger.live().bytes;
  const name = drainReceiptKey(current.desired.environment_id);
  let closing = false;
  let observed = false;
  hooks.journal = (_url: URL, init: RequestInit) => {
    if (init.method === "POST") closing = true;
  };
  current.interventions.request = (url: URL) => {
    if (
      closing &&
      url.searchParams.get("prefix") === name &&
      url.searchParams.has("versions")
    ) {
      observed = true;
      return Response.json({
        items: [
          { name, generation: "813", bucket: url.pathname.split("/").at(-2) },
        ],
      });
    }
    return undefined;
  };
  expect((await handoffPreviewApproval(options)).state).toBe("unknown");
  expect(observed).toBe(true);
  expect(changes).toEqual(["journal"]);
  expect(ledger.live().bytes).toBe(old);
}, 60000);
