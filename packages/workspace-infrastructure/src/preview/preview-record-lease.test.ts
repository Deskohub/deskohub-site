import { expect, jest, test } from "bun:test";
import { previewRecordPlan } from "@deskohub/workspace-cloud-run/preview-environment";
import { withPreviewRecordLease } from "./preview-record-deploy";

const { recordDeploymentWorld } = await import(
  new URL("./preview-record-deploy.test-utils.mjs", import.meta.url).href
);

const ready = async (previous = false) => {
  const {
    mock,
    worlds: [first, second],
  } = await recordDeploymentWorld();
  const [start, older] = first.phases();
  const [incoming] = first.phases("dpl_NextRecord");
  const [other] = second.phases();
  await second.create([], [other]);
  let stage = await first.create([], [start]);
  if (previous) {
    await first.create([start], [older]);
    stage = await first.create([older], [older, incoming]);
  }
  const deployments = previous ? [older, incoming] : [start];
  const { stateAccessToken, request, prNumber, generations } = first.proposal(
    deployments,
    stage
  );
  const input = {
    prNumber,
    deployments,
    generations,
    stateAccessToken,
    request,
  };
  first.calls.length = 0;
  return { mock, first, second, input };
};

for (const previous of [false, true])
  test(
    "the version step can only hold its own settled record stage" +
      (previous ? " alongside a prior deployment" : ""),
    async () => {
      const { first, second, input } = await ready(previous);
      const initial = [first.records(), second.records(), first.accounts()];
      let saved: (() => Promise<boolean>) | undefined;
      let calls = 0;
      const result = await withPreviewRecordLease(input, async (owned) => {
        saved = owned;
        expect(first.rows.has(first.lease)).toBe(true);
        expect(second.rows.has(second.lease)).toBe(false);
        expect(await owned()).toBe(true);
        calls++;
        return "verified";
      });
      expect(result).toBe("verified");
      expect(calls).toBe(1);
      expect(await saved?.()).toBe(false);
      expect(first.rows.has(first.lease)).toBe(false);
      expect([first.records(), second.records(), first.accounts()]).toEqual(
        initial
      );
      const writes = first.calls.filter(
        ({ method }: { method: string }) => method !== "GET"
      );
      expect(writes.map(({ method }: { method: string }) => method)).toEqual([
        "POST",
        "DELETE",
      ]);
      for (const { url } of writes)
        expect(
          url.searchParams.get("name") ??
            decodeURIComponent(url.pathname.split("/o/")[1])
        ).toBe(first.lease);
    }
  );

test("a missing or altered prior or incoming generation never reaches the installation callback", async () => {
  const { first, input } = await ready(true);
  const all = Object.keys(input.generations);
  expect(all).toHaveLength(4);
  let calls = 0;
  const run = async () => ++calls;
  for (const id of all) {
    const generations = { ...input.generations, [id]: "1234567" };
    expect(
      await withPreviewRecordLease({ ...input, generations }, run)
    ).toBeUndefined();
    delete generations[id];
    expect(
      await withPreviewRecordLease({ ...input, generations }, run)
    ).toBeUndefined();
    expect(first.rows.has(first.lease)).toBe(false);
  }
  expect(calls).toBe(0);
});

test("malformed fields, a granted deployment and a supplied ownership check are refused before I/O", async () => {
  const { first, input } = await ready();
  const [, granted, frontend] = first.phases();
  for (const bad of [
    { ...input, deployments: [] },
    { ...input, deployments: [granted] },
    { ...input, deployments: [frontend] },
    { ...input, deployments: [granted, granted] },
    { ...input, owned: () => true },
    { ...input, request: undefined },
    { ...input, prNumber: "1" },
    { ...input, stateAccessToken: "ordinary" },
    { ...input, generations: {} },
    Object.create(input),
    Object.defineProperty({ ...input }, "deployments", {
      get: () => input.deployments,
    }),
  ]) {
    expect(await withPreviewRecordLease(bad, async () => true)).toBeUndefined();
  }
  expect(first.calls).toHaveLength(0);
});

test("a failed installation or changed state ends the callback's authority without a stale success", async () => {
  for (const fault of ["throw", "prior", "new", "lease", "extra", "after"]) {
    const { first, input, mock } = await ready(true);
    let saved: (() => Promise<boolean>) | undefined;
    let afterChange: boolean | undefined;
    const result = await withPreviewRecordLease(input, async (owned) => {
      saved = owned;
      if (fault === "throw") throw new Error("uncertain");
      if (fault === "extra")
        mock.storage.put(`${first.prefix}Stray.json`, "{}");
      else if (fault === "lease") first.rows.delete(first.lease);
      else {
        const plan = previewRecordPlan(input.prNumber, input.deployments);
        const record = plan.records[fault === "prior" ? 0 : 1];
        if (!record) throw new Error("Missing record fixture");
        const id = record.identity.logicalIds.secret;
        const key = `${first.prefix}${id}.json`;
        mock.storage.put(key, first.rows.get(key).text);
      }
      if (fault !== "after") afterChange = await owned();
      return true;
    });
    expect(result, fault).toBeUndefined();
    if (fault !== "after" && fault !== "throw")
      expect(afterChange, fault).toBe(false);
    expect(saved, fault).toBeFunction();
    expect(await saved?.(), fault).toBe(false);
    expect(first.rows.has(first.lease), fault).toBe(false);
  }
}, 30000);

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

// Start once the limit is running, then move in steps so the lease can renew.
const passInstallation = async (
  durationMs: number,
  owned: () => Promise<boolean>
) => {
  const stepMs = 10_000;
  await settle();
  for (let left = durationMs; left > 0; left -= stepMs) {
    jest.advanceTimersByTime(Math.min(stepMs, left));
    await settle();
    if (!(await owned())) return false;
  }
  return true;
};

test("an installation may take just under 11 minutes and no longer", async () => {
  const limitMs = 11 * 60 * 1000;
  for (const durationMs of [limitMs - 1, limitMs]) {
    const { first, input } = await ready();
    let held: boolean | undefined;
    const result = await withPreviewRecordLease(input, async (owned) => {
      held = await passInstallation(durationMs, owned);
      return "verified";
    });
    const inTime = durationMs < limitMs;
    expect(held).toBe(inTime);
    expect(result).toBe(inTime ? "verified" : undefined);
    expect(first.rows.has(first.lease)).toBe(false);
  }
}, 30000);
