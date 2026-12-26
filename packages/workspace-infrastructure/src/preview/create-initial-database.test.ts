import { expect, test } from "bun:test";
import { previewFoundationLogicalIds } from "@deskohub/workspace-cloud-run/preview-environment";
import { previewAction } from "./preview-environment.test-utils";

const { createRequestedFoundation, createRequestedFoundationAndDatabase } =
  await import(
    new URL("./create-requested-foundation.mjs", import.meta.url).href
  );
const { foundationProvider } = await import(
  new URL("./foundation-deploy.test-utils.mjs", import.meta.url).href
);
const { initialDatabaseFixture } = await previewAction(
  "initial-database.test-utils"
);
const { setup, sha } = await previewAction("provider-inventory.test-utils");

const scenario = (onEvent?: (event: string) => Response | undefined) => {
  const mock = foundationProvider();
  const suite = setup();
  const run = mock.forPr(suite, 1);
  const database = initialDatabaseFixture(
    run.desired,
    run.options.request,
    onEvent
  );
  const options = { ...run.options, request: database.request };
  return {
    mock,
    run,
    suite,
    options,
    events: database.events,
    settingsEvents: database.settingsEvents,
    deploy: () => createRequestedFoundationAndDatabase(options),
  };
};

test("the ordinary foundation operation never asks for a connection, even with extra options", async () => {
  const { options, events, deploy } = scenario();
  expect(
    await createRequestedFoundation({
      ...options,
      database: true,
      initializeDatabase: true,
    })
  ).toEqual({
    state: "foundation-created",
    pr_number: 1,
    head_sha: sha("a"),
  });
  expect((await deploy()).state).toBe("refused");
  expect(events).not.toContain("connection");
  expect(events).not.toContain("write");
});

test("a lost settings write reply identifies the uncertain step and never retries it", async () => {
  const run = scenario((event) => {
    if (event === "settings-write") throw new Error("reply lost");
    return undefined;
  });
  expect(await run.deploy()).toEqual({
    state: "refused",
    reason: "settings-unconfirmed",
  });
  expect((await run.deploy()).state).toBe("refused");
  expect(run.events.filter((event: string) => event === "write")).toHaveLength(
    1
  );
  expect(
    run.settingsEvents.filter((event: string) => event === "write")
  ).toHaveLength(1);
});

test("withdrawn demand takes precedence over a failed final database recheck", async () => {
  let listings = 0;
  const run = scenario((event) => {
    if (event === "listed" && ++listings === 3) {
      const pr = run.suite.world.prs.get(1);
      pr.body = "## E2E flows\n- none\n";
      pr.labels = [];
    }
    return undefined;
  });
  expect(await run.deploy()).toEqual({
    state: "refused",
    reason: "request-stale-after-create",
  });
  expect(listings).toBe(3);
  expect(run.events.filter((event: string) => event === "write")).toHaveLength(
    1
  );
});

test("a protected first deployment uses the connection only after all creates and never puts it in Alchemy state", async () => {
  const run = scenario((event) => {
    if (event === "connection") {
      expect(run.mock.writes).toHaveLength(previewFoundationLogicalIds.length);
      expect(run.mock.storage.objects.size).toBe(
        previewFoundationLogicalIds.length
      );
    }
    return undefined;
  });
  expect(await run.deploy()).toEqual({
    state: "database-initialized",
    pr_number: 1,
    head_sha: sha("a"),
  });
  const calls = run.events.filter(
    (event: string) => event === "connection" || event === "write"
  );
  expect(calls).toEqual(["connection", "write"]);
  expect(
    run.settingsEvents.filter((event: string) => event === "write")
  ).toHaveLength(1);
  expect(run.settingsEvents.slice(-2)).toEqual(["listed", "metadata"]);
  expect(run.events.slice(-4)).toEqual([
    "listed",
    "metadata",
    "listed",
    "metadata",
  ]);
  for (const { text } of run.mock.storage.objects.values()) {
    expect(
      /postgres(ql)?:|fixture-1|payload|dataCrc32c|pooler/.test(text)
    ).toBe(false);
  }
  expect((await run.deploy()).state).toBe("refused");
  expect(
    run.settingsEvents.filter((event: string) => event === "write")
  ).toHaveLength(1);
  expect(run.mock.writes).toHaveLength(previewFoundationLogicalIds.length);
  expect(run.events.filter((event: string) => calls.includes(event))).toEqual(
    calls
  );
});

for (const fault of [
  "branch",
  "lease",
  "approval",
  "flows",
  "unexpected-version",
  "stage-drift",
  "provider-exception",
]) {
  test(
    "a change during connection discovery refuses before a write — " + fault,
    async () => {
      let changed = false;
      const run = scenario((event) => {
        if (event === "connection") {
          changed = true;
          if (fault === "branch") run.suite.world.endpoints.delete("br-pr-1");
          if (fault === "lease") run.run.lease.acquired = false;
          if (fault === "approval") run.suite.approvals.length = 0;
          if (fault === "flows")
            run.suite.world.prs.get(1).body = "## E2E flows\n- payments\n";
          if (fault === "stage-drift")
            run.mock.storage.put(run.run.prefix + "Other.json", "{}");
          if (fault === "provider-exception")
            throw new Error("synthetic private provider response");
        }
        if (changed && event === "empty" && fault === "unexpected-version") {
          return Response.json({ versions: [{ name: "unexpected" }] });
        }
        return undefined;
      });
      const result = await run.deploy();
      expect(changed).toBe(true);
      expect(result).toEqual({
        state: "refused",
        reason:
          fault === "flows"
            ? "request-stale-after-create"
            : "database-unconfirmed",
      });
      expect(run.events).not.toContain("write");
    }
  );
}

for (const [fault, reason] of [
  ["lost-reply", "database-unconfirmed"],
  ["permission", "database-unconfirmed"],
  ["approval", "foundation-unconfirmed"],
  ["demand", "request-stale-after-create"],
  ["stage-drift", "foundation-unconfirmed"],
  ["extra-version", "database-unconfirmed"],
  ["unreadable", "database-unconfirmed"],
] as const) {
  test(
    "a possible write is never repeated or repaired — " + fault,
    async () => {
      const run = scenario((event) => {
        if (event === "write") {
          if (fault === "lost-reply")
            throw new Error("synthetic private provider response");
          if (fault === "permission") return Response.json({}, { status: 403 });
          if (fault === "approval") run.suite.approvals.length = 0;
          if (fault === "demand") {
            const pr = run.suite.world.prs.get(1);
            pr.body = "## E2E flows\n- none\n";
            pr.labels = [];
          }
          if (fault === "stage-drift")
            run.mock.storage.put(run.run.prefix + "__lease__.json", "{}");
        }
        if (event === "listed" && fault === "extra-version")
          return Response.json({ versions: [{}, {}] });
        if (event === "metadata" && fault === "unreadable")
          return Response.json({}, { status: 503 });
        return undefined;
      });
      expect(await run.deploy()).toEqual({ state: "refused", reason });
      expect(["refused", "skipped"]).toContain((await run.deploy()).state);
      expect(run.settingsEvents).not.toContain("write");
      expect(
        run.events.filter(
          (event: string) =>
            event !== "empty" && event !== "listed" && event !== "metadata"
        )
      ).toEqual(["connection", "write"]);
      expect(run.mock.writes).toHaveLength(previewFoundationLogicalIds.length);
    }
  );
}
