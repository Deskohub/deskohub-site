import { expect, test } from "bun:test";
import { previewAction } from "./preview-environment.test-utils";

const { createRequestedRegistry } = await import(
  new URL("./create-requested-registry.mjs", import.meta.url).href
);
const { deployment } = await import(
  new URL("./registry-deploy.test-utils.mjs", import.meta.url).href
);
const { setup, sha } = await previewAction("provider-inventory.test-utils");

const created = (pr: number) => ({
  state: "repository-created",
  pr_number: pr,
  head_sha: sha("a"),
});
const refused = { state: "refused", reason: "registry-unconfirmed" };

test("create independent managed registries for two requested PRs at the same head", async () => {
  const suite = setup();
  const first = deployment(suite, 1);
  const second = deployment(suite, 2);
  const runs = [first, second];
  expect(
    await Promise.all(runs.map((run) => createRequestedRegistry(run.options)))
  ).toEqual([created(1), created(2)]);
  expect(first.repository().name).not.toEqual(second.repository().name);
  for (const run of runs) {
    expect(run.writes).toEqual([
      "lease",
      "creating",
      "creating",
      "create",
      "created",
      "release",
    ]);
    expect(suite.registryState.objects.has(run.leaseKey)).toBe(false);
    const { body } = suite.registryState.objects.get(run.row);
    expect(body.status).toBe("created");
    expect(body.attr.name).toBe(run.repository().name);
    expect(JSON.stringify(body)).not.toContain(run.options.sandboxAccessToken);
    expect(await createRequestedRegistry(run.options)).toEqual({
      state: "refused",
      reason: "registry-unverified",
    });
    expect(run.writes).toHaveLength(6);
  }
  expect(suite.writes).toEqual([]);
});

test("decline missing demand before asking about the sandbox", async () => {
  const suite = setup();
  const run = deployment(suite, 1);
  const pr = suite.world.prs.get(1);
  pr.body = "## E2E flows\n- none\n";
  pr.labels = [];
  expect(await createRequestedRegistry(run.options)).toEqual({
    state: "skipped",
    reason: "no-demand",
  });
  expect(run.calls).toEqual([]);
});

interface InitialRun {
  lease: { acquired: boolean };
}

interface Call {
  host: string;
  method: string;
  pathname: string;
}

const project = "cloudresourcemanager.googleapis.com";
const registry = "artifactregistry.googleapis.com";

for (const fault of [
  "project",
  "policy",
  "lease",
  "approval",
  "head",
  "demand",
]) {
  test(`no state changes on an invalid ${fault}`, async () => {
    const suite = setup();
    const run = deployment(suite, 1, (call: Call) => {
      if (fault === "project" && call.host === project && call.method === "GET")
        return Response.json({ state: "ACTIVE" });
      if (fault === "policy" && call.pathname.endsWith("/iam"))
        return Response.json({}, { status: 403 });
    });
    if (fault === "lease") run.lease.acquired = false;
    if (fault === "approval") suite.approvals.length = 0;
    const pr = suite.world.prs.get(1);
    if (fault === "head") pr.head.sha = sha("f");
    if (fault === "demand") pr.body = "## E2E flows\n- invalid\n";
    expect((await createRequestedRegistry(run.options)).state).toBe("refused");
    expect(run.writes).toEqual([]);
    expect(suite.writes).toEqual([]);
    expect(run.repository()).toBeUndefined();
  });
}

test("a second PR cannot authorize a POST after the first loses its lease", async () => {
  const suite = setup();
  let checked = false;
  const first = deployment(
    suite,
    1,
    (call: Call, run: InitialRun, writes: string[]) => {
      if (
        call.host === project &&
        call.method === "GET" &&
        writes.includes("creating")
      ) {
        run.lease.acquired = false;
        checked = true;
      }
    }
  );
  const second = deployment(suite, 2);
  expect(
    await Promise.all([
      createRequestedRegistry(first.options),
      createRequestedRegistry(second.options),
    ])
  ).toEqual([refused, created(2)]);
  expect(checked).toBe(true);
  expect(first.writes).not.toContain("create");
  expect(first.repository()).toBeUndefined();
  expect(
    second.writes.filter((step: string) => step === "create")
  ).toHaveLength(1);
}, 30_000);

test("never adopt, patch or retry a repository after a conflicting create", async () => {
  const suite = setup();
  const mutations: string[] = [];
  const run = deployment(suite, 1, ({ host, method }: Call) => {
    if (host === registry && method !== "GET") {
      mutations.push(method);
      return Response.json(
        {
          error: {
            code: 409,
            status: "ALREADY_EXISTS",
            message: "synthetic-conflict",
          },
        },
        { status: 409 }
      );
    }
  });
  expect(await createRequestedRegistry(run.options)).toEqual(refused);
  expect(mutations).toEqual(["POST"]);
  expect(run.repository()).toBeUndefined();
  expect(suite.writes).toEqual([]);
}, 30_000);

test("refuse a changed approval after deployment without attempting another write", async () => {
  const suite = setup();
  const run = deployment(suite, 1, (call: Call) => {
    if (call.host === registry && call.pathname.endsWith("/dockerImages"))
      suite.approvals.length = 0;
  });
  expect(await createRequestedRegistry(run.options)).toEqual(refused);
  expect(run.repository()).toBeDefined();
  expect(run.writes.filter((step: string) => step === "create")).toHaveLength(
    1
  );
});

for (const key of ["leaseKey", "row"] as const) {
  test(
    "recheck the Alchemy " +
      key +
      " generation after approval, before creating",
    async () => {
      const suite = setup();
      let changed = false;
      const run = deployment(
        suite,
        1,
        (call: Call, _initial: InitialRun, writes: string[]) => {
          if (
            !changed &&
            call.host === project &&
            call.method === "GET" &&
            writes.includes("creating")
          ) {
            const name = run[key];
            const latest = suite.registryState.objects.get(name);
            suite.registryState.putObject(name, structuredClone(latest.body));
            changed = true;
          }
        }
      );
      expect(await createRequestedRegistry(run.options)).toEqual(refused);
      expect(changed).toBe(true);
      expect(
        run.calls.filter(
          (call: Call) => call.host === registry && call.method === "POST"
        )
      ).toEqual([]);
      expect(run.repository()).toBeUndefined();
      expect(suite.writes).toEqual([]);
    }
  );
}

for (const ordinal of [1, 2, 3]) {
  test(
    "stop on an unconfirmed row write at step " +
      ordinal +
      " and never resume an interrupted row",
    async () => {
      const suite = setup();
      let failed = false;
      const run = deployment(
        suite,
        1,
        (call: Call, _initial: InitialRun, writes: string[]) => {
          if (
            call.host === "storage.googleapis.com" &&
            call.method === "POST" &&
            !failed &&
            writes[0] === "lease" &&
            writes.filter((step) => step === "creating").length === ordinal - 1
          ) {
            failed = true;
            return new Response(null, { status: 503 });
          }
        }
      );
      expect(await createRequestedRegistry(run.options)).toEqual(refused);
      expect(failed).toBe(true);
      expect(
        run.calls.filter(
          (call: Call) => call.host === registry && call.method === "POST"
        )
      ).toHaveLength(ordinal === 3 ? 1 : 0);
      expect(run.writes).not.toContain("created");
      expect(suite.writes).toEqual([]);
      if (ordinal > 1) {
        const before = [...run.writes];
        expect((await createRequestedRegistry(run.options)).state).toBe(
          "refused"
        );
        expect(run.writes).toEqual(before);
      }
    }
  );
}

test("bind each build to its own newly created repository even when the head and creation time match", async () => {
  const suite = setup();
  const runs = [deployment(suite, 1), deployment(suite, 2)];
  expect(
    await Promise.all(runs.map((run) => createRequestedRegistry(run.options)))
  ).toEqual([created(1), created(2)]);
  expect(suite.writes).toEqual([]);
  const claims = await Promise.all(runs.map((run) => run.controller.claim()));
  for (const [index, run] of runs.entries()) {
    const claim = claims[index];
    expect(claim.state).toBe("claimed");
    expect(claim.receipt.repositoryIdentity).toEqual({
      generation: suite.registryState.objects.get(run.row).generation,
      created: run.repository().createTime,
    });
  }
  const verify = () =>
    Promise.all(
      runs.map((run, i) => run.controller.beforeBuild(claims[i].receipt))
    );
  const [first, second] = await verify();
  expect(first.state).toBe("verified");
  expect(second.state).toBe("verified");
  const key = runs[0].row;
  suite.registryState.putObject(
    key,
    structuredClone(suite.registryState.objects.get(key).body)
  );
  const [replaced, sibling] = await verify();
  expect(replaced).toEqual({ state: "refused", reason: "registry-unverified" });
  expect(sibling.state).toBe("verified");
  expect(suite.writes).toHaveLength(2);
});

for (const stage of ["create", "operation", "release", "inventory"]) {
  test(`do not confirm or repeat a create after losing the ${stage} response`, async () => {
    const suite = setup();
    let lost = false;
    const run = deployment(suite, 1, (call: Call) => {
      if (lost) return;
      if (
        (stage === "operation" &&
          call.host === registry &&
          call.pathname.includes("/operations/")) ||
        (stage === "release" &&
          call.host === "storage.googleapis.com" &&
          call.method === "DELETE") ||
        (stage === "inventory" &&
          call.host === registry &&
          call.pathname.endsWith("/dockerImages"))
      ) {
        lost = true;
        throw new Error("synthetic transport loss");
      }
    });
    const options = {
      ...run.options,
      request: async (url: string, init: RequestInit) => {
        const response = await run.options.request(url, init);
        if (
          stage === "create" &&
          new URL(url).host === registry &&
          init.method === "POST"
        ) {
          // Google created the repository, but its response never arrived.
          lost = true;
          throw new Error("synthetic transport loss");
        }
        return response;
      },
    };
    expect(await createRequestedRegistry(options)).toEqual(refused);
    expect(lost).toBe(true);
    expect(run.repository()).toBeDefined();
    const before = [...run.writes];
    expect((await createRequestedRegistry(run.options)).state).toBe("refused");
    expect(run.writes).toEqual(before);
    expect(
      run.calls.filter(
        (call: Call) => call.host === registry && call.method === "POST"
      )
    ).toHaveLength(1);
    expect(suite.writes).toEqual([]);
  });
}

test("two callers for one PR cannot both create a repository", async () => {
  const suite = setup();
  const run = deployment(suite, 1);
  const results = await Promise.all([
    createRequestedRegistry(run.options),
    createRequestedRegistry(run.options),
  ]);
  expect(
    results.filter((result) => result.state === "repository-created")
  ).toEqual([created(1)]);
  expect(results.filter((result) => result.state === "refused")).toHaveLength(
    1
  );
  expect(
    run.calls.filter(
      (call: Call) => call.host === registry && call.method === "POST"
    )
  ).toHaveLength(1);
  expect(suite.writes).toEqual([]);
});

for (const stage of ["before", "after"]) {
  for (const changed of ["bucket access", "selection"]) {
    test(`recheck ${changed} ${stage} repository creation`, async () => {
      const suite = setup();
      let checked = false;
      const run = deployment(
        suite,
        1,
        (call: Call, _initial: InitialRun, writes: string[]) => {
          const active =
            stage === "before"
              ? writes.includes("creating") && !writes.includes("create")
              : writes.includes("release");
          if (
            !active ||
            call.host !== "storage.googleapis.com" ||
            !call.pathname.endsWith("/iam")
          )
            return;
          checked = true;
          if (changed === "selection") {
            suite.world.prs.get(1).body = "## E2E flows\n- payments\n";
            return;
          }
          return Response.json({
            etag: "CAESAA==",
            version: 1,
            bindings: [
              {
                role: "roles/storage.objectAdmin",
                members: ["projectEditor:deskohub-workspace-sandbox"],
              },
            ],
          });
        }
      );
      const result = await createRequestedRegistry(run.options);
      if (stage === "after" && changed === "selection") {
        expect(result).toEqual({
          state: "refused",
          reason: "request-stale-after-create",
        });
        expect(run.repository()).toBeDefined();
        const writes = [...run.writes];
        expect((await createRequestedRegistry(run.options)).state).toBe(
          "refused"
        );
        expect(run.writes).toEqual(writes);
      } else {
        expect(result).toEqual(refused);
      }
      expect(checked).toBe(true);
      expect(
        run.calls.filter(
          (call: Call) => call.host === registry && call.method === "POST"
        )
      ).toHaveLength(stage === "before" ? 0 : 1);
      expect(suite.writes).toEqual([]);
    });
  }
}

test("refuse registry creation on missing/duplicate provenance tokens, refused lookup, soft-deleted history or late drift", async () => {
  const softDeleted = (name: string) =>
    Response.json({
      items: [
        {
          bucket: "deskohub-workspace-sandbox-preview-environments-state",
          name,
          generation: "919",
        },
      ],
    });

  for (const kind of [
    "missing-request-token",
    "missing-receipt-token",
    "duplicate-tokens",
    "refused-lookup",
    "soft-deleted-confirmation",
    "soft-deleted-drain",
    "late-before-create",
    "drift-on-readback",
  ]) {
    const suite = setup();
    const run = deployment(suite, 1, (call: Call) => {
      if (
        kind === "refused-lookup" &&
        call.host === "storage.googleapis.com" &&
        call.pathname.endsWith("/o")
      ) {
        return new Response(null, { status: 403 });
      }
    });
    const baseRequest = run.options.request;
    let driftActive = false;
    const options = {
      ...run.options,
      ...(kind === "missing-request-token" && {
        deploymentRequestToken: undefined,
      }),
      ...(kind === "missing-receipt-token" && {
        receiptAccessToken: undefined,
      }),
      ...(kind === "duplicate-tokens" && {
        receiptAccessToken: run.options.deploymentRequestToken,
      }),
      request: async (input: string, init: RequestInit) => {
        const url = new URL(input);
        const prefix = url.searchParams.get("prefix") ?? "";
        if (
          kind === "late-before-create" &&
          run.writes.includes("creating") &&
          !run.writes.includes("create")
        ) {
          driftActive = true;
        }
        if (kind === "drift-on-readback" && run.writes.includes("release")) {
          driftActive = true;
        }
        if (
          url.host === "storage.googleapis.com" &&
          url.searchParams.get("softDeleted") === "true" &&
          ((kind === "soft-deleted-confirmation" &&
            prefix.startsWith("preview-deployment-confirmations/v1/")) ||
            ((kind === "soft-deleted-drain" || driftActive) &&
              prefix.startsWith("preview-drains/v1/")))
        ) {
          return softDeleted(prefix);
        }
        return baseRequest(input, init);
      },
    };
    const result = await createRequestedRegistry(options);
    expect(result.state).toBe("refused");
    if (kind === "drift-on-readback") {
      expect(result).toEqual(refused);
    } else if (kind === "late-before-create") {
      expect(
        run.calls.filter(
          (call: Call) => call.host === registry && call.method === "POST"
        )
      ).toHaveLength(0);
    } else {
      expect(run.writes).toEqual([]);
    }
    expect(suite.writes).toEqual([]);
  }
});
