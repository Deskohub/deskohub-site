import { expect, test } from "bun:test";
import { decodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import * as Redacted from "effect/Redacted";
import { previewAction } from "./preview-environment.test-utils";

const { installedSandbox, confirmedAfterInventory } = await import(
  new URL("./installed-preview.test-utils.mjs", import.meta.url).href
);
const { createInstalledPreview, createInstalledServices } = await import(
  new URL("./create-requested-foundation.mjs", import.meta.url).href
);
const { readPreviewRecordStage } = await previewAction("deployment-stage");

const operations = [
  "container",
  "intent",
  "version",
  "confirmed",
  "api",
  "worker",
  "frontend",
];
const timeout = 120000;
const roles = (run: ReturnType<ReturnType<typeof installedSandbox>["forPr"]>) =>
  run.decisions.map((entry: { operation: string }) => entry.operation);
const invalid = { state: "refused", reason: "runtime-unconfigured" };
const initial = (
  run: ReturnType<ReturnType<typeof installedSandbox>["forPr"]>,
  publishing = true
) => ({
  state: publishing ? "publishing-configured" : "services-created",
  pr_number: Number(run.desired.resources.pr_number),
  head_sha: run.desired.version.head_sha,
});
test(
  "a fresh preview runs from the installed bytes through its second probe",
  async () => {
    const { forPr, sandbox } = installedSandbox();
    const run = forPr(1);
    const result = await createInstalledPreview(run.options);
    expect(result).toEqual(initial(run));
    expect(roles(run)).toEqual(operations);
    expect(run.decisions.every(Object.isFrozen)).toBe(true);
    expect(run.probes).toHaveLength(2);
    expect(run.record.rejected).toEqual([]);
    const record = decodePreviewEnvironmentBinding(
      run.record.runtime.frontend()
    );
    expect(record?.expected.deploymentId).toBe(
      run.approved.vercel_deployment_id
    );
    expect(record?.expected.prNumber).toBe(1);
    expect(record?.expected.commitSha).toBe(run.desired.version.head_sha);
    expect(run.record.runtime.api(run.record.identity.version)).toEqual(
      run.record.runtime.frontend()
    );
    expect(sandbox.recordVersions.size).toBe(0);
    const stage = await readPreviewRecordStage({
      desired: run.desired,
      deployments: [
        { deploymentId: run.approved.vercel_deployment_id, phase: "frontend" },
      ],
      accessToken: run.options.sandboxAccessToken,
      request: run.options.request,
    });
    expect(stage?.records[0].phase).toBe("frontend");
    expect(JSON.stringify([...run.decisions, result])).not.toContain(
      record?.deployment.origin
    );
    expect((await createInstalledPreview(run.options)).state).not.toBe(
      "publishing-configured"
    );
    expect(roles(run)).toEqual(operations);
  },
  timeout
);

test(
  "installed service readiness can stop before enabling any queue publisher",
  async () => {
    const { forPr } = installedSandbox();
    const run = forPr(1);
    expect(await createInstalledServices(run.options)).toEqual(
      initial(run, false)
    );
    expect(roles(run)).toEqual(operations);
    expect(run.probes).toHaveLength(1);
    expect(run.record.rejected).toEqual([]);
    expect(confirmedAfterInventory(run.record, "run.googleapis.com")).toBe(
      true
    );
  },
  timeout
);

test(
  "the first service receipt requires the installed version through service readback",
  async () => {
    const world = installedSandbox();
    let removed = false;
    const run: Deployment = world.forPr(
      1,
      undefined,
      ({ url, method }: Call) => {
        if (
          !removed &&
          run.probes.length === 1 &&
          method === "GET" &&
          url.hostname === "run.googleapis.com"
        ) {
          secret(world, run).versions.versions = [];
          removed = true;
        }
      }
    );
    const result = await createInstalledServices(run.options);
    expect(removed).toBe(true);
    expect(result).toEqual({
      state: "refused",
      reason: "services-unconfirmed",
    });
    expect(roles(run)).toEqual(operations);
    expect(world.sandbox.writes.filter(isGrant)).toBeEmpty();
  },
  timeout
);

test(
  "no demand skips before reading runtime credentials or making a request",
  async () => {
    const { suite, forPr } = installedSandbox();
    const { options, record } = forPr(1);
    const pr = suite.world.prs.get(1);
    pr.body = "## E2E flows\n- none\n";
    pr.labels = [];
    let access = 0;
    const input = {
      ...options,
      get recordAccess() {
        access++;
        throw new Error("unconfigured");
      },
    };
    expect(await createInstalledPreview(input)).toEqual({
      state: "skipped",
      reason: "no-demand",
    });
    expect(access).toBe(0);
    expect(record.calls).toEqual([]);
  },
  timeout
);

test(
  "an installed preview refuses missing, extra or shared authority before touching the foundation",
  async () => {
    const { forPr, sandbox } = installedSandbox();
    const { record, options, decisions } = forPr(1);
    const access = record.credentials;
    for (const change of [
      { recordAccess: undefined },
      { authorizeRecord: undefined },
      { sendFrontend: undefined },
      { acceptRuntimeBinding: () => true },
      {
        recordAccess: {
          ...access,
          versionAccessToken: options.sandboxAccessToken,
        },
      },
      {
        recordAccess: {
          ...access,
          bindingJournalToken: options.approvalAccessToken,
        },
      },
      {
        recordAccess: {
          ...access,
          containerAccessToken: access.grantAccessToken,
        },
      },
      {
        recordAccess: {
          ...access,
          stateAccessToken: Redacted.value(access.stateAccessToken),
        },
      },
      {
        recordAccess: {
          ...access,
          versionAccessToken: options.credentials.GH_TOKEN,
        },
      },
      { recordAccess: { ...access, expected: {} } },
    ])
      expect(await createInstalledPreview({ ...options, ...change })).toEqual(
        invalid
      );
    expect(sandbox.writes).toEqual([]);
    expect(record.calls).toEqual([]);
    expect(decisions).toEqual([]);
  },
  timeout
);

type World = ReturnType<typeof installedSandbox>;
type Deployment = ReturnType<World["forPr"]>;
interface Call {
  url: URL;
  method: string;
}
const isGrant = ({ url }: Call) =>
  url.hostname === "cloudtasks.googleapis.com" &&
  url.pathname.endsWith(":setIamPolicy");
const isService = ({ url, method }: Call) =>
  method === "POST" &&
  url.hostname === "run.googleapis.com" &&
  url.pathname.endsWith("/services");
const secret = (world: World, run: Deployment) =>
  world.sandbox.sandbox.secrets.get(run.record.identity.name);
const servesFrontend = (run: Deployment) => {
  try {
    return run.record.runtime.frontend().length > 0;
  } catch {
    return false;
  }
};
const callsFor = (run: Deployment, credential: string, suffix: string) =>
  run.record.calls.filter(
    (c: { role: string; method: string; path: string }) =>
      c.role === credential && c.method === "POST" && c.path.endsWith(suffix)
  );

test(
  "two same-commit previews retain distinct records, permissions and queue grants",
  async () => {
    const world = installedSandbox();
    const a = world.forPr(1);
    const b = world.forPr(2);
    expect(a.desired.version.head_sha).toBe(b.desired.version.head_sha);
    const [one, two] = await Promise.all([
      createInstalledPreview(a.options),
      createInstalledPreview(b.options),
    ]);
    expect(one).toEqual(initial(a));
    expect(two).toEqual(initial(b));
    for (const [run, sibling] of [
      [a, b],
      [b, a],
    ] as const) {
      expect(roles(run)).toEqual(operations);
      expect(
        run.record.runtime.api(sibling.record.identity.version)
      ).toBeUndefined();
      expect(
        decodePreviewEnvironmentBinding(run.record.runtime.frontend())?.expected
          .prNumber
      ).toBe(Number(run.desired.resources.pr_number));
      expect(callsFor(run, "version", ":addVersion")).toHaveLength(1);
      expect(run.record.rejected).toBeEmpty();
      expect(run.probes).toHaveLength(2);
    }
    const before = b.record.runtime.frontend();
    secret(world, a).accessPolicy.bindings = [];
    expect(servesFrontend(a)).toBe(false);
    expect(b.record.runtime.frontend()).toEqual(before);
  },
  timeout
);

for (const step of operations)
  test(
    "no later writes follow a non-boolean record decision at " + step,
    async () => {
      const { forPr, sandbox } = installedSandbox();
      const run = forPr(1);
      run.hooks.decide = ({ operation }: { operation: string }) =>
        operation === step ? "true" : true;
      const result = await createInstalledPreview(run.options);
      expect(result).toEqual({
        state: "refused",
        reason: "deployment-binding-unverified",
      });
      expect(roles(run)).toEqual(
        operations.slice(0, operations.indexOf(step) + 1)
      );
      expect(callsFor(run, "version", ":addVersion")).toHaveLength(
        operations.indexOf(step) > 2 ? 1 : 0
      );
      expect(callsFor(run, "grant", ":setIamPolicy")).toHaveLength(
        Math.max(0, operations.indexOf(step) - 4)
      );
      expect(sandbox.writes.some(isService)).toBe(step === "frontend");
      expect(sandbox.writes.filter(isGrant)).toBeEmpty();
      expect(servesFrontend(run)).toBe(false);
      expect(run.probes).toBeEmpty();
    },
    timeout
  );

for (const drift of [
  "lease",
  "approval",
  "database",
  "request",
  "reader",
] as const)
  test(
    "a changed " +
      drift +
      " inside the last record decision withholds frontend access",
    async () => {
      const world = installedSandbox();
      const run = world.forPr(1);
      let missing = false;
      let changed = false;
      const read = run.options.request;
      run.options.request = async (input: string, init: RequestInit) => {
        if (missing && String(input).endsWith("-database/versions/1")) {
          changed = true;
          return new Response(null, { status: 404 });
        }
        return read(input, init);
      };
      run.hooks.decide = ({ operation }: { operation: string }) => {
        if (operation === "frontend") {
          if (drift === "lease") run.lease.acquired = false;
          if (drift === "approval") run.approvalRecord.generation = "9991";
          if (drift === "database") missing = true;
          if (drift === "request")
            world.suite.world.prs.get(1).state = "closed";
          if (drift === "reader") secret(world, run).accessPolicy.bindings = [];
        }
        return true;
      };
      const result = await createInstalledPreview(run.options);
      if (drift === "database") expect(changed).toBe(true);
      expect(roles(run)).toEqual(operations);
      expect(result.state).toBe("refused");
      expect(callsFor(run, "grant", ":setIamPolicy")).toHaveLength(2);
      expect(servesFrontend(run)).toBe(false);
      expect(run.probes).toBeEmpty();
      expect(world.sandbox.writes.filter(isGrant)).toBeEmpty();
    },
    timeout
  );

for (const point of ["service", "probe", "publisher", "confirmation"] as const)
  test(
    "an installed version changed at the " +
      point +
      " step cannot authorize the next operation",
    async () => {
      const world = installedSandbox();
      let changed = false;
      const change = () => {
        const entry = secret(world, run);
        entry.versions.versions[0].etag = '"replaced"';
        changed = true;
      };
      const run: Deployment = world.forPr(1, undefined, (call: Call) => {
        if (
          !changed &&
          ((point === "service" && isService(call)) ||
            (point === "publisher" && isGrant(call)))
        )
          change();
      });
      const send = run.options.sendFrontend;
      const result = await createInstalledPreview({
        ...run.options,
        sendFrontend: async (url: URL, init: RequestInit) => {
          const reply = await send(url, init);
          if (
            point === "probe" ||
            (point === "confirmation" && run.probes.length === 2)
          )
            change();
          return reply;
        },
      });
      expect(changed).toBe(true);
      expect(result.state).toBe("refused");
      if (point === "service") {
        expect(run.probes).toBeEmpty();
        expect(world.sandbox.writes.filter(isService)).toHaveLength(1);
        expect(servesFrontend(run)).toBe(false);
      }
      if (point === "publisher")
        expect(world.sandbox.writes.filter(isGrant)).toHaveLength(1);
      if (point === "probe")
        expect(world.sandbox.writes.filter(isGrant)).toBeEmpty();
      if (point === "confirmation") expect(run.probes).toHaveLength(2);
    },
    timeout
  );

test(
  "an uncertain version write cannot be repeated or replaced by an in-memory handoff",
  async () => {
    const { forPr, sandbox } = installedSandbox();
    const run = forPr(1);
    const read = run.options.request;
    let lost = false;
    let handoff = false;
    const options = {
      ...run.options,
      request: async (input: string, init: RequestInit) => {
        const reply = await read(input, init);
        if (
          String(input).endsWith(run.record.identity.name + ":addVersion") &&
          init.method === "POST"
        ) {
          lost = true;
          throw new Error("reply lost");
        }
        return reply;
      },
    };
    expect((await createInstalledPreview(options)).state).toBe("refused");
    expect(lost).toBe(true);
    expect(roles(run)).toEqual(["container", "intent", "version"]);
    expect(run.record.runtime.record).toBeInstanceOf(Uint8Array);
    expect(run.record.runtime.api(run.record.identity.version)).toBeUndefined();
    expect(servesFrontend(run)).toBe(false);
    const before = sandbox.writes.length;
    expect((await createInstalledPreview(run.options)).state).not.toBe(
      "publishing-configured"
    );
    expect(
      (
        await createInstalledPreview({
          ...run.options,
          acceptRuntimeBinding: () => {
            handoff = true;
            return true;
          },
        })
      ).state
    ).toBe("refused");
    expect(handoff).toBe(false);
    expect(sandbox.writes).toHaveLength(before);
    expect(callsFor(run, "version", ":addVersion")).toHaveLength(1);
    expect(run.probes).toBeEmpty();
  },
  timeout
);

test(
  "installation takes its own copy of the readers, writers and decisions",
  async () => {
    const { forPr } = installedSandbox();
    const run = forPr(1);
    const selected = { ...run.options.recordAccess };
    const input = { ...run.options, recordAccess: selected };
    const result = createInstalledServices(input);
    selected.grantAccessToken = selected.containerAccessToken;
    selected.bindingJournalToken = "";
    input.request = () => {
      throw new Error("changed transport");
    };
    input.authorizeRecord = () => false;
    input.sendFrontend = () => new Response(null, { status: 503 });
    expect(await result).toEqual(initial(run, false));
    expect(roles(run)).toEqual(operations);
    expect(run.probes).toHaveLength(1);
  },
  timeout
);
