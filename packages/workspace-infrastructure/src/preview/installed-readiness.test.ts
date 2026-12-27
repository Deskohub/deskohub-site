import { expect, test } from "bun:test";
import { previewRecordStack } from "@deskohub/workspace-cloud-run/preview-environment";
import { previewAction } from "./preview-environment.test-utils";
import { serveFrontend } from "./preview-frontend.test-utils";

const { inspectRequestedPreview } = await import(
  new URL("./inspect-requested-preview.mjs", import.meta.url).href
);
const {
  firstCoverage,
  firstPreviewPair,
  firstPublicationWorld,
  publishFirstPreview,
  publishPreviewPair,
} = await import(
  new URL("./first-preview-publication.test-utils.mjs", import.meta.url).href
);
const { isPreviewMetadataRead } = await import(
  new URL("./preview-review.test-utils.mjs", import.meta.url).href
);
const { approvalRecordBytes } = await previewAction("approval-record");
const { concurrentPreviews, sha } = await previewAction(
  "provider-inventory.test-utils"
);
const { deploymentBindingKey } = await previewAction(
  "deployment-binding-journal"
);
const { previewRecordStateKey } = await previewAction("preview-state");

const timeout = 240_000;
const refused = { state: "refused", reason: "deployment-binding-unverified" };
const writerRoles = new Set([
  "state",
  "container",
  "grant",
  "version",
  "journal",
]);
const rawLeakPattern =
  /synthetic-|stub-|vercel\.app|postgres|projects\/|Bearer/i;

type RecordCall = { role: string; method: string; host: string; path: string };
type RefusedResult = { state?: string; reason?: string };
type PublishedWorld = Awaited<
  ReturnType<typeof publishPreviewPair>
>["original"];

const installedSecret = (world: PublishedWorld) =>
  world.sandbox.sandbox.secrets.get(
    world.publication.provisioned.record.identity.name
  );

const observeOptions = (world: PublishedWorld) => ({
  ...world.publication.provisioned.options,
  database: world.database,
});

const changeAfterFrontend = (
  request: (url: string, init?: RequestInit) => Promise<Response>,
  send: (url: string, init: RequestInit) => Promise<Response>,
  change: () => void
) => {
  let replied = false;
  return {
    request: async (url: string, init?: RequestInit) => {
      const result = await request(url, init);
      if (
        replied &&
        new URL(url).host === "cloudresourcemanager.googleapis.com"
      )
        change();
      return result;
    },
    sendFrontend: async (url: string, init: RequestInit) => {
      const response = await send(url, init);
      replied = response.status === 200;
      return response;
    },
  };
};

const expectRefusedShape = (result: RefusedResult, reason?: string) => {
  expect(result.state).toBe("refused");
  expect(Object.keys(result).sort()).toEqual(["reason", "state"]);
  if (reason !== undefined) expect(result.reason).toBe(reason);
  expect(JSON.stringify(result)).not.toMatch(rawLeakPattern);
};

test(
  "both previews require their own installation and continuous approval across the frontend probe",
  async () => {
    const { original, sibling } = await publishPreviewPair(
      firstPreviewPair({ installed: true })
    );
    const ownRun = original.publication.provisioned;
    const siblingRun = sibling.publication.provisioned;
    const ownRecord = ownRun.record;
    const siblingRecord = siblingRun.record;
    const validToken = ownRun.options.bindingJournalToken;
    const siblingToken = siblingRun.options.bindingJournalToken;
    expect(siblingToken).not.toBe(validToken);

    const beforeWrites = original.sandbox.writes.length;
    const ownCallsBefore = ownRecord.calls.length;
    const siblingCallsBefore = siblingRecord.calls.length;
    const ownProbesBefore = ownRun.probes.length;
    const siblingProbesBefore = siblingRun.probes.length;

    const [first, second] = await Promise.all([
      original.observe(),
      sibling.observe(),
    ]);
    expect(Object.keys(first).sort()).toEqual([
      "flows",
      "generation",
      "head_sha",
      "pr_number",
      "run_e2e",
      "state",
    ]);
    expect(first).toEqual({
      state: "observed",
      pr_number: 1,
      head_sha: original.desired.version.head_sha,
      generation: first.generation,
      flows: "admin",
      run_e2e: true,
    });
    expect(second).toEqual({
      state: "observed",
      pr_number: 2,
      head_sha: sibling.desired.version.head_sha,
      generation: second.generation,
      flows: "admin",
      run_e2e: true,
    });
    expect(first.generation).not.toBe(second.generation);
    expect(JSON.stringify([first, second])).not.toMatch(rawLeakPattern);
    expect(ownRun.probes).toHaveLength(ownProbesBefore + 1);
    expect(siblingRun.probes).toHaveLength(siblingProbesBefore + 1);
    expect(original.sandbox.writes).toHaveLength(beforeWrites);

    for (const [record, start] of [
      [ownRecord, ownCallsBefore],
      [siblingRecord, siblingCallsBefore],
    ] as const) {
      const later: RecordCall[] = record.calls.slice(start);
      expect(later.some((call) => call.role === "viewer")).toBe(true);
      expect(later.every(isPreviewMetadataRead)).toBe(true);
      expect(later.some((call) => writerRoles.has(call.role))).toBe(false);
      expect(record.rejected).toBeEmpty();
    }

    // Reordering the same approved rows leaves this installation current.
    const savedVersions = structuredClone(original.ledger.versions);
    try {
      const rows = original.approvals().approvals;
      const advanced = approvalRecordBytes([rows[1], rows[0]]);
      expect(advanced).toBeDefined();
      original.ledger.put(advanced);
      const continued = await original.observe();
      expect(continued).toEqual(first);
      expect(ownRun.probes).toHaveLength(ownProbesBefore + 2);
    } finally {
      original.ledger.versions.splice(
        0,
        original.ledger.versions.length,
        ...savedVersions
      );
    }

    // Full publication readers (change + progress + binding journal) also pass through observePublishedPreview.
    const coverage = await firstCoverage(original);
    const probesBeforeCoverage = ownRun.probes.length;
    const withPublicationReaders = await inspectRequestedPreview({
      ...coverage.sample.options,
      database: original.database,
    });
    expect(withPublicationReaders).toEqual(first);
    expect(ownRun.probes).toHaveLength(probesBeforeCoverage + 1);

    // Caller-supplied verifier/override fields are ignored on both healthy and invalid calls.
    const fakeVerify = async () => ({
      state: "record-verified",
      stage: {},
      binding_digest: "0".repeat(64),
      version: "1",
    });
    const base = observeOptions(original);
    const { bindingJournalToken: _omitted, ...withoutReader } = base;
    const probesBeforeRejects = ownRun.probes.length;

    const nonEnumerable = { ...withoutReader };
    Object.defineProperty(nonEnumerable, "bindingJournalToken", {
      value: validToken,
      enumerable: false,
    });
    let getterCalls = 0;
    const getterReader = { ...withoutReader };
    Object.defineProperty(getterReader, "bindingJournalToken", {
      enumerable: true,
      get() {
        getterCalls++;
        return validToken;
      },
    });
    const inherited = Object.assign(
      Object.create({ bindingJournalToken: validToken }),
      withoutReader
    );
    const proxied = new Proxy(base, {});

    const rejectedInputs: unknown[] = [
      withoutReader,
      {
        ...withoutReader,
        verifyRecord: fakeVerify,
        verifyPublishedRecord: fakeVerify,
        record: await fakeVerify(),
      },
      { ...base, bindingJournalToken: undefined },
      { ...base, bindingJournalToken: null },
      { ...base, bindingJournalToken: "" },
      { ...base, bindingJournalToken: "invalid token" },
      { ...base, bindingJournalToken: new String(validToken) },
      nonEnumerable,
      getterReader,
      inherited,
      proxied,
      { ...base, bindingJournalToken: base.sandboxAccessToken },
      { ...base, bindingJournalToken: base.approvalAccessToken },
      { ...base, bindingJournalToken: base.deploymentRequestToken },
      { ...base, bindingJournalToken: base.receiptAccessToken },
      { ...base, bindingJournalToken: base.credentials.GH_TOKEN },
      { ...base, bindingJournalToken: base.credentials.NEON_API_KEY },
      { ...base, bindingJournalToken: base.credentials.VERCEL_CLIENT_SECRET },
      { ...base, bindingJournalToken: siblingToken },
      {
        ...coverage.sample.options,
        database: original.database,
        bindingJournalToken: siblingToken,
      },
      {
        ...coverage.sample.options,
        database: original.database,
        bindingJournalToken: undefined,
      },
    ];
    for (const candidate of rejectedInputs) {
      const result = await inspectRequestedPreview(candidate);
      expectRefusedShape(result);
      expect(result.reason).toMatch(
        /^(deployment-binding-unverified|readiness-unverified)$/
      );
    }
    expect(getterCalls).toBe(0);
    // Wrong database pin on an installed preview also refuses before the frontend.
    expectRefusedShape(
      await original.observe({ database: sibling.database }),
      "probe-unverified"
    );
    // None of those invalid or cross-PR readers ever reached the frontend.
    expect(ownRun.probes).toHaveLength(probesBeforeRejects);
    expect(original.sandbox.writes).toHaveLength(beforeWrites);

    // Healthy call with ignored override fields still succeeds once.
    expect(
      await original.observe({
        requested: sibling.options.requested,
        readLease: () => undefined,
        readApprovals: () => [],
        deploymentOrigin: "https://wrong.example",
        verifyRecord: () => undefined,
        verifyPublishedRecord: () => undefined,
      })
    ).toEqual(first);
    expect(ownRun.probes).toHaveLength(probesBeforeRejects + 1);
    expect(await sibling.observe()).toEqual(second);
  },
  timeout
);

test(
  "installed readiness rejects missing journals, broken approval continuity and record metadata drift before the frontend, and catches changes during the frontend GET",
  async () => {
    const world = firstPublicationWorld(1, { installed: true });
    const { observed } = await publishFirstPreview(world);
    const run = world.publication.provisioned;
    const { record } = run;
    const secret = installedSecret(world);
    const version = secret.versions.versions[0];
    const rowKey = previewRecordStateKey(
      world.desired.environment_id,
      record.identity.logicalIds.secret
    );
    const beforeWrites = world.sandbox.writes.length;

    const assertRejectedBeforeFrontend = async (
      label: string,
      extra: {
        request?: (url: string, init?: RequestInit) => Promise<Response>;
      } = {}
    ) => {
      const probesBefore = run.probes.length;
      const result = await world.observe(extra);
      expect(result, label).toEqual(refused);
      expectRefusedShape(result, "deployment-binding-unverified");
      expect(run.probes, label).toHaveLength(probesBefore);
    };

    // 1. Record secret policy missing required bindings.
    const savedBindings = structuredClone(secret.accessPolicy.bindings);
    try {
      secret.accessPolicy.bindings = [];
      await assertRejectedBeforeFrontend("policy bindings removed");
    } finally {
      secret.accessPolicy.bindings = savedBindings;
    }

    // 2. Record version disabled or etag drifted.
    const savedVersionState = version.state;
    try {
      version.state = "DISABLED";
      await assertRejectedBeforeFrontend("version disabled");
    } finally {
      version.state = savedVersionState;
    }

    const savedVersionEtag = version.etag;
    try {
      version.etag = '"drifted-version"';
      await assertRejectedBeforeFrontend("version etag drifted");
    } finally {
      version.etag = savedVersionEtag;
    }

    // 3. Record container metadata drifted.
    const savedContainerEtag = secret.secret.live.etag;
    try {
      secret.secret.live.etag = '"drifted-container"';
      await assertRejectedBeforeFrontend("container etag drifted");
    } finally {
      secret.secret.live.etag = savedContainerEtag;
    }

    // 4. Record stack Alchemy row missing.
    const savedRow = world.sandbox.storage.objects.get(rowKey);
    expect(savedRow).toBeDefined();
    try {
      world.sandbox.storage.objects.delete(rowKey);
      await assertRejectedBeforeFrontend("record stage row missing");
    } finally {
      world.sandbox.storage.objects.set(rowKey, savedRow);
    }

    // 5. Missing binding journal intent or confirmed record.
    for (const phase of ["intent", "confirmed"] as const) {
      const missingKey = deploymentBindingKey(
        world.desired.environment_id,
        world.desired.version.head_sha,
        phase
      );
      const forward = run.options.request;
      await assertRejectedBeforeFrontend(`missing journal ${phase}`, {
        request: async (url: string, init?: RequestInit) => {
          const parsed = new URL(url);
          if (
            parsed.host === "storage.googleapis.com" &&
            (parsed.searchParams.get("prefix") === missingKey ||
              decodeURIComponent(parsed.pathname).endsWith(`/${missingKey}`))
          ) {
            return parsed.searchParams.has("prefix")
              ? Response.json({})
              : Response.json({ error: { code: 404 } }, { status: 404 });
          }
          return forward(url, init);
        },
      });
    }

    // 6. Broken approval continuity: PR approval removed and later re-added.
    const savedLedger = structuredClone(world.ledger.versions);
    try {
      const [row] = world.approvals().approvals;
      world.ledger.put(approvalRecordBytes([]));
      world.ledger.put(approvalRecordBytes([row]));
      await assertRejectedBeforeFrontend("approval continuity gap");
    } finally {
      world.ledger.versions.splice(
        0,
        world.ledger.versions.length,
        ...savedLedger
      );
    }

    // Confirm baseline is healthy again before testing mid-probe mutations.
    expect(await world.observe()).toEqual(observed);

    // 7. Changes DURING the single frontend GET must be rejected after the probe.
    const midProbeCases: Array<{
      name: string;
      mutate: () => () => void;
      expectedReason?: string;
    }> = [
      {
        name: "record policy etag changed",
        mutate: () => {
          const prev = secret.accessPolicy.etag;
          secret.accessPolicy.etag = '"changed-mid-probe"';
          return () => {
            secret.accessPolicy.etag = prev;
          };
        },
      },
      {
        name: "record policy access revoked",
        mutate: () => {
          const prev = structuredClone(secret.accessPolicy.bindings);
          secret.accessPolicy.bindings = [];
          return () => {
            secret.accessPolicy.bindings = prev;
          };
        },
      },
      {
        name: "record version etag changed",
        mutate: () => {
          const prev = version.etag;
          version.etag = '"version-mid-probe"';
          return () => {
            version.etag = prev;
          };
        },
      },
      {
        name: "record container etag changed",
        mutate: () => {
          const prev = secret.secret.live.etag;
          secret.secret.live.etag = '"container-mid-probe"';
          return () => {
            secret.secret.live.etag = prev;
          };
        },
      },
      {
        name: "record Alchemy row generation bumped",
        mutate: () => {
          const prev = structuredClone(
            world.sandbox.storage.objects.get(rowKey)
          );
          world.sandbox.storage.objects.set(rowKey, {
            ...prev,
            generation: String(Number(prev.generation) + 1),
          });
          return () => {
            world.sandbox.storage.objects.set(rowKey, prev);
          };
        },
      },
      {
        name: "approval ledger advanced during probe",
        mutate: () => {
          const prev = structuredClone(world.ledger.versions);
          const rows = world.approvals().approvals;
          world.ledger.put(approvalRecordBytes(rows));
          return () => {
            world.ledger.versions.splice(
              0,
              world.ledger.versions.length,
              ...prev
            );
          };
        },
      },
      {
        name: "flow selection changed during probe",
        expectedReason: "request-stale",
        mutate: () => {
          const prev = world.pr.body;
          world.pr.body = "## E2E flows\n- account\n";
          return () => {
            world.pr.body = prev;
          };
        },
      },
    ];

    for (const { name, mutate, expectedReason } of midProbeCases) {
      const probesBefore = run.probes.length;
      let status = 0;
      let restore: (() => void) | undefined;
      try {
        const result = await world.observe({
          sendFrontend: async (url: string, init: RequestInit) => {
            const reply = await run.options.sendFrontend(url, init);
            status = reply.status;
            restore = mutate();
            return reply;
          },
        });
        expect(status, name).toBe(200);
        expect(run.probes, name).toHaveLength(probesBefore + 1);
        expectRefusedShape(result, expectedReason);
      } finally {
        restore?.();
      }
    }

    // Binding journal becoming missing during the frontend GET is also caught.
    {
      const probesBefore = run.probes.length;
      let status = 0;
      let hideConfirmed = false;
      const confirmedKey = deploymentBindingKey(
        world.desired.environment_id,
        world.desired.version.head_sha,
        "confirmed"
      );
      const forward = run.options.request;
      const result = await world.observe({
        request: async (url: string, init?: RequestInit) => {
          const parsed = new URL(url);
          if (
            hideConfirmed &&
            parsed.host === "storage.googleapis.com" &&
            (parsed.searchParams.get("prefix") === confirmedKey ||
              decodeURIComponent(parsed.pathname).endsWith(`/${confirmedKey}`))
          ) {
            return parsed.searchParams.has("prefix")
              ? Response.json({})
              : Response.json({ error: { code: 404 } }, { status: 404 });
          }
          return forward(url, init);
        },
        sendFrontend: async (url: string, init: RequestInit) => {
          const reply = await run.options.sendFrontend(url, init);
          status = reply.status;
          hideConfirmed = true;
          return reply;
        },
      });
      expect(status).toBe(200);
      expect(run.probes).toHaveLength(probesBefore + 1);
      expectRefusedShape(result, "deployment-binding-unverified");
    }

    // The final project policy check can finish after the frontend does.
    // The version still has to match when reporting that observation.
    try {
      const afterPolicy = await world.observe(
        changeAfterFrontend(
          run.options.request,
          run.options.sendFrontend,
          () => {
            version.state = "DISABLED";
          }
        )
      );
      expect(version.state).toBe("DISABLED");
      expectRefusedShape(afterPolicy, "deployment-binding-unverified");
    } finally {
      version.state = savedVersionState;
    }

    expect(world.sandbox.writes).toHaveLength(beforeWrites);
    expect(await world.observe()).toEqual(observed);
  },
  timeout
);

test("readiness snapshots plain input without evaluating dynamic settings", async () => {
  const {
    runs: [own],
  } = concurrentPreviews(undefined, false, [sha("a"), sha("a")]);
  const a = serveFrontend(1, sha("a"), own.deployed.api.revision);
  try {
    let reads = 0;
    const input = {
      ...own.options,
      ...a,
      readPr: () => {
        reads++;
        return undefined;
      },
    };
    for (const field of ["env", "credentials", "database"] as const) {
      const dynamic = Object.defineProperty({ ...input[field] }, "dynamic", {
        enumerable: true,
        get() {
          reads++;
          return "unexpected";
        },
      });
      const result = await inspectRequestedPreview({
        ...input,
        [field]: dynamic,
      });
      expect(reads).toBe(0);
      expectRefusedShape(result, "readiness-unverified");
    }
    expect(a.calls).toBeEmpty();
  } finally {
    await a.dispose();
  }
});

test("standalone readiness requires an absent record stack on both sides of the probe", async () => {
  const {
    suite,
    queues,
    runs: [own],
  } = concurrentPreviews(undefined, false, [sha("a"), sha("a")]);
  const a = serveFrontend(1, sha("a"), own.deployed.api.revision);
  const recordPrefix = `${previewRecordStack}/${own.desired.environment_id}/`;
  const rowKey = `${recordPrefix}runtime-record.json`;
  try {
    // Healthy standalone probe passes with absent record stack.
    expect(await inspectRequestedPreview({ ...own.options, ...a })).toEqual(
      a.observed("admin")
    );
    expect(a.calls).toEqual([a.url]);

    // Malformed bindingJournalToken on a standalone simulation never downgrades to standalone.
    for (const bad of [undefined, "", own.options.sandboxAccessToken]) {
      const result = await inspectRequestedPreview({
        ...own.options,
        ...a,
        bindingJournalToken: bad,
      });
      expectRefusedShape(result, "deployment-binding-unverified");
    }
    expect(a.calls).toEqual([a.url]);

    // Unreadable record stack listing rejects before the frontend GET.
    const unreadable = await inspectRequestedPreview({
      ...own.options,
      ...a,
      request: async (url: string, init?: RequestInit) => {
        const parsed = new URL(url);
        if (
          parsed.host === "storage.googleapis.com" &&
          parsed.searchParams.get("prefix") === recordPrefix
        ) {
          return Response.json({ error: { code: 500 } }, { status: 500 });
        }
        return own.options.request(url, init);
      },
    });
    expectRefusedShape(unreadable, "deployment-binding-unverified");
    expect(a.calls).toEqual([a.url]);

    // Unexpected record stack object before probe rejects before the frontend GET.
    queues.putObject(rowKey, { status: "created" });
    try {
      const occupied = await inspectRequestedPreview({ ...own.options, ...a });
      expectRefusedShape(occupied, "deployment-binding-unverified");
      expect(a.calls).toEqual([a.url]);
    } finally {
      queues.objects.delete(rowKey);
    }

    // Record stack appearing DURING the frontend GET is rejected after the probe.
    let status = 0;
    try {
      const appeared = await inspectRequestedPreview({
        ...own.options,
        database: a.database,
        sendFrontend: async (url: string, init: RequestInit) => {
          const reply = await a.sendFrontend(url, init);
          status = reply.status;
          queues.putObject(rowKey, { status: "created" });
          return reply;
        },
      });
      expect(status).toBe(200);
      expectRefusedShape(appeared, "deployment-binding-unverified");
    } finally {
      queues.objects.delete(rowKey);
    }

    try {
      const afterPolicy = await inspectRequestedPreview({
        ...own.options,
        database: a.database,
        ...changeAfterFrontend(own.options.request, a.sendFrontend, () => {
          queues.putObject(rowKey, { status: "created" });
        }),
      });
      expect(queues.objects.has(rowKey)).toBe(true);
      expectRefusedShape(afterPolicy, "deployment-binding-unverified");
    } finally {
      queues.objects.delete(rowKey);
    }

    try {
      const afterLease = await inspectRequestedPreview({
        ...own.options,
        database: a.database,
        ...changeAfterFrontend(own.options.request, a.sendFrontend, () => {
          own.lease.acquired = false;
        }),
      });
      expect(own.lease.acquired).toBe(false);
      expectRefusedShape(afterLease);
    } finally {
      own.lease.acquired = true;
    }

    // Restored standalone simulation passes again.
    expect(await inspectRequestedPreview({ ...own.options, ...a })).toEqual(
      a.observed("admin")
    );
    expect(suite.writes).toEqual([]);
  } finally {
    await a.dispose();
  }
});
