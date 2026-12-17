import { expect, test } from "bun:test";

const { finishedFrontend, releaseFixture } = await import(
  new URL("./approval-release.test-utils.mjs", import.meta.url).href
);
const { releasePreviewApproval, verifyReleasedPreview } = await import(
  new URL(
    "../../../../.github/actions/workspace-backend-preview/approval-release-controller.mjs",
    import.meta.url
  ).href
);

const refused = { state: "unknown", reason: "approval-release-unverified" };
const verified = {
  state: "cleanup-verified",
  merged: true,
  database: "absent",
};

test("only after every ordered cleanup proof release the approved row and retain its exact independent history", async () => {
  const closed = await finishedFrontend();
  const {
    options,
    ledger,
    seal,
    permissions,
    readSettings,
    external,
    changes,
    scope,
  } = releaseFixture(closed);
  const before = JSON.parse(ledger.live().bytes);
  expect(before.approvals.length).toBeGreaterThan(1);
  expect(await verifyReleasedPreview(options)).toEqual(refused);
  expect(changes).toEqual([]);
  expect(await releasePreviewApproval(options)).toEqual(verified);
  expect(changes).toEqual(["seal", "approval"]);
  expect(permissions.length).toBeGreaterThan(1);
  expect(readSettings.length).toBeGreaterThan(1);
  expect(external.length).toBeGreaterThan(1);
  const expected = {
    ...before,
    approvals: before.approvals.filter(
      ({ pr_number }: { pr_number: string }) =>
        pr_number !== scope.approval.pr_number
    ),
  };
  expect(JSON.parse(ledger.live().bytes)).toEqual(expected);
  const bytes = new TextDecoder().decode(seal.live.bytes);
  expect(JSON.parse(bytes)).toMatchObject(scope.approval);
  expect(bytes).not.toMatch(/https:|vercel\.app|synthetic-|credentials|token/i);
  const readonly = {
    ...options,
    authorizeApprovalRelease: undefined,
    approvalRetirementAccessToken: undefined,
  };
  const count = permissions.length;
  expect(await verifyReleasedPreview(readonly)).toEqual(verified);
  expect(permissions).toHaveLength(count);
  expect(await releasePreviewApproval(options)).toEqual(refused);
  expect(changes).toEqual(["seal", "approval"]);
}, 120000);

test("closing without merging waits for the integration to retire the exact branch", async () => {
  const closed = await finishedFrontend({ merged: false });
  const { options, changes, permissions } = releaseFixture(closed);
  expect(await releasePreviewApproval(options)).toEqual({
    state: "wait",
    reason: "integration-cleanup",
    database: "present",
    merged: false,
  });
  expect(changes).toEqual([]);
  expect(permissions).toHaveLength(0);
  closed.current.capture.retired = true;
  expect(await releasePreviewApproval(options)).toEqual({
    ...verified,
    merged: false,
  });
  expect(await verifyReleasedPreview(options)).toEqual({
    ...verified,
    merged: false,
  });
  expect(changes).toEqual(["seal", "approval"]);
}, 120000);

test("failed settings, changed ownership or an external dependency keep the PR's approval live", async () => {
  const closed = await finishedFrontend();
  for (const reason of [
    "no-settings",
    "wrong-team",
    "wrong-project",
    "other-ref",
    "unverified",
    "remaining",
    "no-external",
    "non-boolean",
    "missing-approval",
    "withdrawn",
    "after-seal",
    "late-settings",
    "reopened",
    "before-read",
    "sibling-updated",
    "read-only-token",
    "stale-lease",
    "journal-lost",
  ]) {
    const { options, changes, hooks, ledger, seal, state } =
      releaseFixture(closed);
    const before = structuredClone(ledger.live());
    const { pr, run } = closed.current;
    const lease = structuredClone(run.lease);
    const originalState = pr.state;
    if (reason === "no-settings") options.readBranchSettings = undefined;
    if (reason === "wrong-team") state.team_id = "team_other";
    if (reason === "wrong-project") state.project_id = "prj_other";
    if (reason === "other-ref") state.head_ref += "changed";
    if (reason === "unverified") state.complete = false;
    if (reason === "remaining") state.entries.push({ id: "unremoved" });
    if (reason === "no-external") options.verifyExternalCleanup = undefined;
    if (reason === "non-boolean") hooks.external = () => 1;
    if (reason === "missing-approval")
      options.authorizeApprovalRelease = undefined;
    if (reason === "withdrawn") hooks.authorize = () => "true";
    if (reason === "read-only-token")
      options.approvalRetirementAccessToken = options.approvalAccessToken;
    if (reason === "after-seal") hooks.authorize = () => !seal.live;
    if (reason === "late-settings")
      hooks.settings = () =>
        seal.live ? { ...state, complete: false } : structuredClone(state);
    if (reason === "reopened") pr.state = "open";
    if (reason === "before-read")
      hooks.external = () => {
        pr.state = "open";
        return true;
      };
    if (reason === "stale-lease")
      hooks.authorize = () => {
        run.lease.run_id = "77";
        return true;
      };
    if (reason === "sibling-updated")
      hooks.authorize = () => {
        const changed = JSON.parse(before.bytes);
        changed.approvals[0].head_sha = "1".repeat(40);
        ledger.put(JSON.stringify(changed), "9123");
        return true;
      };
    if (reason === "journal-lost")
      hooks.seal = (_url: URL, init: RequestInit) => {
        if (init.method === "POST") throw new Error("unconfirmed release");
      };
    expect(await releasePreviewApproval(options), reason).toEqual(refused);
    expect(changes, reason).toEqual(
      ["journal-lost", "late-settings", "after-seal"].includes(reason)
        ? ["seal"]
        : []
    );
    if (reason !== "sibling-updated")
      expect(ledger.live(), reason).toEqual(before);
    pr.state = originalState;
    Object.assign(run.lease, lease);
    if (seal.live) {
      hooks.authorize = () => true;
      hooks.settings = () => state;
      expect(await verifyReleasedPreview(options)).toEqual(refused);
      expect(await releasePreviewApproval(options)).toEqual(refused);
      expect(changes).toEqual(["seal"]);
    }
  }
}, 120000);

test("a lost approval write response can only be resolved by a complete independent read", async () => {
  const closed = await finishedFrontend();
  const { options, hooks, ledger, seal, permissions, changes, state } =
    releaseFixture(closed);
  const before = structuredClone(ledger.live());
  hooks.changed = () => {
    throw new Error("lost approval upload reply");
  };
  expect(await releasePreviewApproval(options)).toEqual(refused);
  expect(changes).toEqual(["seal", "approval"]);
  const after = structuredClone(ledger.live());
  expect(after.generation).not.toEqual(before.generation);
  const approved = permissions.length;
  expect(await releasePreviewApproval(options)).toEqual(refused);
  expect(await verifyReleasedPreview(options)).toEqual(verified);
  state.complete = false;
  expect(await verifyReleasedPreview(options)).toEqual(refused);
  state.complete = true;
  const original = seal.live;
  const payload = JSON.parse(new TextDecoder().decode(original.bytes));
  for (const fields of [
    { cleanup_digest: "3".repeat(64) },
    { plan_generation: "31" },
    { build_generation: "4" },
    { cloud_generation: "5" },
    { workflow_id: "95" },
    { approval_generation: "965" },
    { run_id: "8725" },
    { controller_sha: "3".repeat(40) },
    { head_ref: "feat/other" },
    { neon_branch_id: "br-foreign" },
    { vercel_deployment_id: "dpl_foreign" },
    { closed_at: "2026-01-02T03:04:05Z" },
    {
      observed_at: payload.closed_at
        .replace(".000Z", "Z")
        .replace("Z", ".000Z"),
    },
  ]) {
    seal.live = {
      ...original,
      bytes: new TextEncoder().encode(
        JSON.stringify({ ...payload, ...fields })
      ),
    };
    expect(
      await verifyReleasedPreview(options),
      Object.keys(fields)[0]
    ).toEqual(refused);
  }
  seal.live = original;
  seal.softDeleted.push({ generation: "900" });
  expect(await verifyReleasedPreview(options)).toEqual(refused);
  seal.softDeleted.length = 0;
  hooks.external = () => false;
  expect(await verifyReleasedPreview(options)).toEqual(refused);
  hooks.external = () => true;
  closed.add("dpl_after", "6".repeat(40), 500);
  expect(await verifyReleasedPreview(options)).toEqual(refused);
  closed.entries.delete("dpl_after");
  ledger.put(before.bytes, "969");
  expect(await verifyReleasedPreview(options)).toEqual(refused);
  const unrelated = JSON.parse(after.bytes);
  unrelated.approvals[0].head_sha = "1".repeat(40);
  ledger.put(JSON.stringify(unrelated), "976");
  expect(await verifyReleasedPreview(options)).toEqual(verified);
  unrelated.approvals[0].head_ref = closed.scope.approval.head_ref;
  ledger.put(JSON.stringify(unrelated), "979");
  expect(await verifyReleasedPreview(options)).toEqual(refused);
  expect(permissions.length).toBe(approved);
  expect(changes).toEqual(["seal", "approval"]);
}, 120000);

test("the release journal, ledger and cleanup evidence must use separate access", async () => {
  const closed = await finishedFrontend();
  const { options, changes, permissions } = releaseFixture(closed);
  const names = [
    "approvalAccessToken",
    "sandboxAccessToken",
    "receiptAccessToken",
    "journalAccessToken",
    "retirementAccessToken",
    "deploymentJournalAccessToken",
    "approvalReleaseAccessToken",
    "approvalRetirementAccessToken",
  ];
  for (const [i, left] of names.entries()) {
    for (const right of names.slice(i + 1)) {
      let calls = 0;
      const same = {
        ...options,
        [right]: options[left],
        request: () => {
          calls++;
          throw new Error("unexpected request");
        },
      };
      expect(await releasePreviewApproval(same), left + " = " + right).toEqual(
        refused
      );
      if (right !== "approvalRetirementAccessToken")
        expect(await verifyReleasedPreview(same)).toEqual(refused);
      expect(calls, left + " = " + right).toBe(0);
    }
  }
  expect(changes).toEqual([]);
  expect(permissions).toEqual([]);
}, 120000);

test("check the lease, branch and deployment again after the release decision", async () => {
  const closed = await finishedFrontend();
  const { capture, run } = closed.current;
  const lease = structuredClone(run.lease);
  for (const drift of ["lease", "branch", "deployment"]) {
    const { options, seal, ledger, hooks, changes } = releaseFixture(closed);
    const original = structuredClone(ledger.live());
    let changed = false;
    hooks.authorize = () => {
      if (seal.live && !changed) {
        changed = true;
        if (drift === "lease") run.lease.run_id = "77";
        if (drift === "branch") capture.retired = false;
        if (drift === "deployment")
          closed.add("dpl_another", "7".repeat(40), 1000);
      }
      return true;
    };
    try {
      expect(await releasePreviewApproval(options), drift).toEqual(refused);
      expect(changed).toBe(true);
      expect(changes, drift).toEqual(["seal"]);
      expect(ledger.live(), drift).toEqual(original);
      expect(await releasePreviewApproval(options)).toEqual(refused);
      expect(changes, drift).toEqual(["seal"]);
    } finally {
      Object.assign(run.lease, lease);
      capture.retired = true;
      closed.entries.delete("dpl_another");
    }
  }
}, 120000);

test("a branch returning after the ledger write is an unverified release, never a pending cleanup", async () => {
  const closed = await finishedFrontend();
  const { options, hooks, changes } = releaseFixture(closed);
  hooks.changed = () => {
    closed.current.capture.retired = false;
  };
  expect(await releasePreviewApproval(options)).toEqual(refused);
  expect(changes).toEqual(["seal", "approval"]);
  expect(await verifyReleasedPreview(options)).toEqual(refused);
  expect(await releasePreviewApproval(options)).toEqual(refused);
  closed.current.capture.retired = true;
  expect(await verifyReleasedPreview(options)).toEqual(verified);
  expect(changes).toEqual(["seal", "approval"]);
}, 120000);
