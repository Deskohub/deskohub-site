import { expect, test } from "bun:test";
import * as Redacted from "effect/Redacted";
import {
  previewDatabaseEndpoint,
  previewGenerationHeader,
} from "./preview-generation";
import { previewProbeTarget } from "./preview-probe-target";
import { previewProofIdentity } from "./preview-proof-target";

const direct = "postgresql://ep-proof.example.neon.tech/neondb";
const databaseEndpoint = previewDatabaseEndpoint(direct);
if (!databaseEndpoint) throw new Error("Invalid synthetic endpoint");
const expected = {
  prNumber: 1878,
  headRef: "feat/preview",
  commitSha: "a".repeat(40),
  deploymentId: "dpl_mock",
  neonBranchId: "br-synthetic",
  databaseEndpoint,
};
const env = {
  VERCEL_ENV: "preview",
  VERCEL_GIT_PROVIDER: "github",
  VERCEL_GIT_REPO_ID: "1015951989",
  VERCEL_GIT_COMMIT_REF: expected.headRef,
  VERCEL_GIT_COMMIT_SHA: expected.commitSha,
  VERCEL_DEPLOYMENT_ID: expected.deploymentId,
  VERCEL_URL: "workspace-abc.vercel.app",
  WORKSPACE_API_ORIGIN: "https://other.invalid",
};
const input = {
  expected,
  env,
  deploymentOrigin: `https://${env.VERCEL_URL}`,
  databaseUrl: Redacted.make(direct),
};

test("derives only the tagged API probe and its own untagged audience and invoker", () => {
  const identity = previewProofIdentity(expected);
  if (!identity) throw new Error("Missing synthetic target");
  const { resources } = identity.desired;
  const result = previewProbeTarget(input);
  expect(result).toEqual({
    audience: resources.service_origins.api,
    invoker: resources.service_accounts["frontend-invoker"],
    url: `${resources.service_origins.api.replace("https://", "https://c-aaaaaaaaaaaaaaaa---")}/api/internal/backend-preview`,
    requestHeaders: { [previewGenerationHeader]: identity.generation },
  });
  expect(
    previewProbeTarget({
      ...input,
      databaseUrl: Redacted.make(
        direct.replace("ep-proof.", "ep-proof-pooler.")
      ),
    })
  ).toEqual(result);
});

test("refuses missing, inherited, stale and foreign Vercel settings", () => {
  for (const key of Object.keys(env).filter((key) =>
    key.startsWith("VERCEL_")
  )) {
    for (const value of [undefined, "", "other"]) {
      expect(
        previewProbeTarget({ ...input, env: { ...env, [key]: value } })
      ).toBeUndefined();
    }
  }
  expect(
    previewProbeTarget({ ...input, env: Object.create(env) })
  ).toBeUndefined();
  for (const host of [
    "workspace-git-main.vercel.app",
    "workspace.example.com",
    "workspace.vercel.app/path",
    "workspace.vercel.app:443",
  ]) {
    expect(
      previewProbeTarget({
        ...input,
        env: { ...env, VERCEL_URL: host },
        deploymentOrigin: `https://${host}`,
      })
    ).toBeUndefined();
  }
  expect(
    previewProbeTarget({
      ...input,
      deploymentOrigin: "https://sibling.vercel.app",
    })
  ).toBeUndefined();
  expect(
    previewProbeTarget({ ...input, expected: { ...expected, prNumber: 0 } })
  ).toBeUndefined();
  for (const url of [
    `${direct}2`,
    direct.replace("ep-proof", "ep-sibling"),
    "",
  ]) {
    expect(
      previewProbeTarget({ ...input, databaseUrl: Redacted.make(url) })
    ).toBeUndefined();
  }
});

test("reads each Vercel setting once, so a drifting getter cannot pass", () => {
  const reads = new Map<string, number>();
  const drifting = Object.defineProperties(
    {},
    Object.fromEntries(
      Object.entries(env).map(([key, good]) => [
        key,
        {
          enumerable: true,
          get: () => {
            const count = (reads.get(key) ?? 0) + 1;
            reads.set(key, count);
            return count === 1 ? good : "workspace-git-main.vercel.app";
          },
        },
      ])
    )
  );
  expect(previewProbeTarget({ ...input, env: drifting })).toEqual(
    previewProbeTarget(input)
  );
  expect([...reads.values()].every((count) => count === 1)).toBe(true);
});

test("fails closed when a reader throws", () => {
  const throwing = Object.defineProperty({ ...env }, "VERCEL_URL", {
    enumerable: true,
    get: () => {
      throw new Error("broken reader");
    },
  });
  expect(previewProbeTarget({ ...input, env: throwing })).toBeUndefined();
  expect(
    Reflect.apply(previewProbeTarget, undefined, [
      { ...input, databaseUrl: direct },
    ])
  ).toBeUndefined();
});
