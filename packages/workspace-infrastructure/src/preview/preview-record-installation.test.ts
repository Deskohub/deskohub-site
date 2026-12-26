import { expect, test } from "bun:test";
import * as Redacted from "effect/Redacted";

const { recordForInstallation } = await import(
  new URL("./preview-record-installation.test-utils.mjs", import.meta.url).href
);
const { installPreviewRecordVersion, verifyPreviewRecordVersion } =
  await import(
    new URL("./preview-record-installation.mjs", import.meta.url).href
  );
const blocked = { state: "unknown", reason: "deployment-binding-unverified" };

for (const previous of [false, true])
  test("a real record lease binds the original ungranted container through both reader steps" +
    (previous ? " on a push" : ""), async () => {
    const { first, other, sample, install, inspect, gain, services, frontend } =
      await recordForInstallation(previous);
    const initial = [
      first.accounts(),
      first.records(),
      other.accounts(),
      other.records(),
    ];
    const leases: boolean[] = [];
    sample.hooks.approve = () => {
      leases.push(first.rows.has(first.lease));
      return true;
    };
    expect(await verifyPreviewRecordVersion(inspect)).toEqual(blocked);
    const answer = await installPreviewRecordVersion(install);
    expect(answer.state).toBe("binding-confirmed");
    expect(leases).toEqual([true, true, true]);
    expect(first.rows.has(first.lease)).toBe(false);
    expect(sample.writes).toEqual(["intent", "version", "confirmed"]);
    expect(sample.read("intent").secret_generation).toBe(sample.generation);
    expect([
      first.accounts(),
      first.records(),
      other.accounts(),
      other.records(),
    ]).toEqual(initial);
    expect(await verifyPreviewRecordVersion(inspect)).toEqual(answer);
    expect(await installPreviewRecordVersion(install)).toEqual(blocked);
    for (const next of [services, frontend]) {
      await gain(next);
      expect(inspect.stage.records.at(-1).secret.generation).not.toBe(
        sample.generation
      );
      const before = first.calls.length;
      expect(await verifyPreviewRecordVersion(inspect)).toEqual(answer);
      expect(
        first.calls
          .slice(before)
          .every(({ method }: { method: string }) => method === "GET")
      ).toBe(true);
      expect(await installPreviewRecordVersion(install)).toEqual(blocked);
    }
    expect(sample.writes).toEqual(["intent", "version", "confirmed"]);
  }, 60000);

test("only the ungranted deployment's own settled stage with separate authority may start an installation", async () => {
  const { first, sample, install, services } = await recordForInstallation();
  const { stage, installation } = install;
  for (const invalid of [
    { ...install, deployments: [] },
    { ...install, deployments: [services] },
    { ...install, stage: { ...stage, generations: {} } },
    { ...install, stage: { ...stage, accounts: {} } },
    { ...install, stage: { ...stage, records: [] } },
    { ...install, installation: { ...installation, owned: () => true } },
    { ...install, accessToken: install.stateAccessToken },
    { ...install, stateAccessToken: "ordinary" },
    ...[
      installation.versionAccessToken,
      installation.bindingJournalToken,
      installation.sandboxAccessToken,
    ].map((token) => ({ ...install, stateAccessToken: Redacted.make(token) })),
  ]) {
    expect(await installPreviewRecordVersion(invalid)).toEqual(blocked);
    expect(first.rows.has(first.lease)).toBe(false);
  }
  expect(sample.writes).toEqual([]);
  expect(sample.decisions).toEqual([]);
}, 30000);

test("a later reader generation is no substitute for the original container evidence", async () => {
  const { history, sample, install, inspect, gain, services } =
    await recordForInstallation();
  const answer = await installPreviewRecordVersion(install);
  expect(answer.state).toBe("binding-confirmed");
  await gain(services);
  const original = history.pinned;
  const row = JSON.parse(original.text);
  for (const change of [
    undefined,
    { ...original, generation: "123" },
    { ...original, text: JSON.stringify({ ...row, downstream: ["foreign"] }) },
  ]) {
    history.pinned = change;
    expect(await verifyPreviewRecordVersion(inspect)).toEqual(blocked);
  }
  history.pinned = original;
  expect(await verifyPreviewRecordVersion(inspect)).toEqual(answer);
  sample.hooks.current = () => false;
  expect(await verifyPreviewRecordVersion(inspect)).toEqual(blocked);
  expect(sample.writes).toEqual(["intent", "version", "confirmed"]);
}, 30000);

for (const fault of ["lease", "prior", "late", "version", "confirmed"])
  test(`an installation stops without replay on ${fault}`, async () => {
    const { first, mock, sample, install, prior } =
      await recordForInstallation(true);
    const advance = () => {
      const [key, row] = first
        .records()
        .find(([name]: [string]) => !name.endsWith("__lease__.json"));
      mock.storage.put(key, row.text);
    };
    sample.hooks.approve = ({ operation }: { operation: string }) => {
      if (operation === "version") {
        if (fault === "lease") first.rows.delete(first.lease);
        if (fault === "prior" && prior.length) advance();
      }
      return true;
    };
    sample.hooks.after = (phase: string) => {
      if (phase === fault) throw new Error("reply lost");
      if (fault === "late" && phase === "confirmed") advance();
    };
    expect(await installPreviewRecordVersion(install)).toEqual(blocked);
    expect(first.rows.has(first.lease)).toBe(false);
    const expected = ["intent"];
    if (fault !== "prior" && fault !== "lease") expected.push("version");
    if (fault === "late" || fault === "confirmed") expected.push("confirmed");
    expect(sample.writes).toEqual(expected);
    expect(await installPreviewRecordVersion(install)).toEqual(blocked);
    expect(sample.writes).toEqual(expected);
  }, 30000);

test("the holder verifies an installed record while the environment is leased and the record stack stays idle", async () => {
  const { verifyRecordDuringEnvironmentApply } = await import(
    new URL("./preview-record-installation.mjs", import.meta.url).href
  );
  expect(verifyRecordDuringEnvironmentApply).toBeFunction();
  const { first, install, inspect, sample, services, frontend, gain } =
    await recordForInstallation(true);
  const { previewStagePrefix } = await import(
    new URL(
      "../../../../.github/actions/workspace-backend-preview/preview-state.mjs",
      import.meta.url
    ).href
  );
  const proof = await installPreviewRecordVersion(install);
  expect(proof.state).toBe("binding-confirmed");
  const env = `${previewStagePrefix(first.desired.environment_id)}__lease__.json`;
  const pin = (key: string, token: string, until = Date.now() + 120000) =>
    first.rows.set(key, {
      generation: "83726411",
      text: JSON.stringify({ token, expiresAt: until }),
    });
  const current = async () => true;
  const check = (owned: () => Promise<boolean> = current) =>
    verifyRecordDuringEnvironmentApply({ ...inspect, owned });
  pin(env, "our-environment");
  expect(await check()).toEqual(blocked);
  first.rows.delete(env);
  for (const next of [services, frontend]) {
    await gain(next);
    expect(await check()).toEqual(blocked);
    pin(env, "our-environment");
    expect(await verifyPreviewRecordVersion(inspect)).toEqual(blocked);
    expect(await check()).toEqual(proof);
    expect(await check(async () => false)).toEqual(blocked);
    let held = true;
    sample.hooks.current = () => {
      held = false;
      return true;
    };
    expect(await check(async () => held)).toEqual(blocked);
    sample.hooks.current = () => {
      pin(env, "other-run");
      return true;
    };
    expect(await check()).toEqual(blocked);
    sample.hooks.current = undefined;
    pin(env, "our-environment");
    pin(first.lease, "different-stack");
    expect(await check()).toEqual(blocked);
    first.rows.delete(first.lease);
    pin(env, "our-environment", Date.now() - 1);
    expect(await check()).toEqual(blocked);
    first.rows.delete(env);
  }
  expect(sample.writes).toEqual(["intent", "version", "confirmed"]);
}, 60000);
