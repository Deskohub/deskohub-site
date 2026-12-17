import { expect, test } from "bun:test";
import {
  previewAccountLogicalIds,
  previewFrontendGrantLogicalId,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import { previewAction } from "./preview-environment.test-utils";
import { applyGrantRetirement } from "./preview-grant-retirement";
import { makePreviewGrantRetirementState } from "./preview-grant-retirement-state";
import type { SyntheticCall } from "./preview-registry-state.test-utils";

const { initialServiceSandbox } = await import(
  new URL("./initial-service-deploy.test-utils.mjs", import.meta.url).href
);
const { closingOptions, publishForDrain } = await import(
  new URL("./preview-shutdown.test-utils.mjs", import.meta.url).href
);
const { setup } = await previewAction("provider-inventory.test-utils");
const { prepareAdmissionWithdrawal } =
  await previewAction("closure-controller");

const fullyPublished = async () => {
  const mock = initialServiceSandbox();
  const run = mock.forPr(setup(), 1);
  await publishForDrain(run);
  const options = closingOptions(run);
  const step = await prepareAdmissionWithdrawal(options, "frontend");
  expect(step.state).toBe("prepared");
  return {
    mock,
    run,
    step,
    scope: {
      accessToken: Redacted.make(String(options.sandboxAccessToken)),
      request: options.request,
    },
  };
};

test("a retained account update or a different retiring member blocks the entire plan before the first row write", async () => {
  const { mock, run, step, scope } = await fullyPublished();
  const before = mock.writes.length;
  const { objects, calls } = mock.storage;
  const lease = run.prefix + "__lease__.json";
  for (const id of [
    previewAccountLogicalIds.api,
    previewFrontendGrantLogicalId,
  ]) {
    const original = objects.get(run.prefix + id + ".json");
    const originalText = original.text;
    const row = JSON.parse(originalText);
    if (id === previewFrontendGrantLogicalId) row.attr.member = "allUsers";
    else row.props.displayName = "Unexpected replacement";
    original.text = JSON.stringify(row);
    const saved = structuredClone(objects);
    const from = calls.length;
    let authorized = false;
    expect(
      await applyGrantRetirement({
        ...scope,
        ...step,
        action: "frontend",
        authorize: async () => {
          authorized = true;
          return false;
        },
      })
    ).toBeUndefined();
    expect(authorized).toBe(false);
    expect(mock.writes).toHaveLength(before);
    const changed = calls
      .slice(from)
      .filter((call: SyntheticCall) => call.method !== "GET");
    expect(
      changed.map(({ method, url }: SyntheticCall) => [
        method,
        url.searchParams.get("name") ??
          decodeURIComponent(url.pathname.split("/o/").at(-1) ?? ""),
      ])
    ).toEqual([
      ["POST", lease],
      ["DELETE", lease],
    ]);
    expect(objects).toEqual(saved);
    original.text = originalText;
  }
}, 30000);

test("admission changes require a complete publishing selection even with all the expected stage generations", async () => {
  const { mock, step, scope } = await fullyPublished();
  const actions: ReadonlyArray<"frontend" | "api"> = ["frontend", "api"];
  const from = mock.storage.calls.length;
  for (const action of actions) {
    const generations = { ...step.generations };
    if (action === "api") delete generations[previewFrontendGrantLogicalId];
    const result = await makePreviewGrantRetirementState({
      ...scope,
      prNumber: 1,
      action,
      generations,
      publishing: step.publishing.slice(1),
    }).pipe(
      Effect.scoped,
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.runPromiseExit
    );
    expect(Exit.isFailure(result)).toBe(true);
  }
  expect(mock.storage.calls).toHaveLength(from);
}, 30000);
