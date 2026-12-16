import { describe, expect, test } from "bun:test";
import {
  previewAccountLogicalIds,
  previewEnvironmentResources,
  previewEnvironmentState,
} from "@deskohub/workspace-cloud-run/preview-environment";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { evaluate } from "../stack-evaluation.test-utils";
import {
  declarePreviewEnvironmentAccounts,
  type PreviewAccountRole,
  previewAccountIds,
} from "./preview-environment-accounts";

const repositoryId = 1015951989;
const maximumPrNumber = 999_999_999;
const scope = (prNumber: number) =>
  previewEnvironmentResources({ repositoryId, prNumber });

const declare = (
  prNumber: number,
  stage = scope(prNumber).environment_id,
  stack = { name: previewEnvironmentState.stack, stage }
) =>
  evaluate(
    declarePreviewEnvironmentAccounts(prNumber).pipe(
      Effect.provideService(Alchemy.Stage, stage)
    ),
    stack
  );

const roles: ReadonlyArray<PreviewAccountRole> = [
  "api",
  "worker",
  "frontend-invoker",
  "tasks-invoker",
  "scheduler-invoker",
];
const logicalIds = [
  "PreviewEnvironmentAccountApi",
  "PreviewEnvironmentAccountWorker",
  "PreviewEnvironmentAccountFrontendInvoker",
  "PreviewEnvironmentAccountTasksInvoker",
  "PreviewEnvironmentAccountSchedulerInvoker",
];

const accountIds = (prNumber: number) =>
  Object.fromEntries(
    Object.entries(scope(prNumber).service_accounts).map(([role, email]) => [
      role,
      String(email).split("@")[0] ?? "",
    ])
  );

const declaredAccountIds = ({
  resources,
}: Awaited<ReturnType<typeof declare>>) =>
  Object.values(resources).map((entry) => entry.Props.accountId);

describe("per-PR preview environment service accounts", () => {
  test("keys exactly the five environment roles by stable logical IDs", () => {
    expect<ReadonlyArray<string>>(
      Object.keys(previewAccountLogicalIds)
    ).toEqual(roles);
    expect<ReadonlyArray<string>>(
      Object.keys(scope(1878).service_accounts).sort()
    ).toEqual([...roles].sort());
    expect<ReadonlyArray<string>>(
      Object.values(previewAccountLogicalIds)
    ).toEqual(logicalIds);
  });

  test("rejects contract drift before any accounts can be declared", async () => {
    const env = scope(1878);
    const emails = env.service_accounts;
    const { api, ...others } = emails;
    for (const service_accounts of [
      others,
      { ...emails, extra: api },
      { ...others, replacement: api },
      { ...emails, api: api.replace(env.project, "foreign-project") },
      {
        ...emails,
        api: ["", `${env.project}.iam.gserviceaccount.com`].join("@"),
      },
    ]) {
      const result = await Effect.runPromiseExit(
        previewAccountIds({ ...env, service_accounts })
      );
      expect(Exit.isFailure(result)).toBe(true);
    }
  });

  test("declares one account per role at the top level and nothing else", async () => {
    const { exit, resources } = await declare(1878);
    expect(exit._tag).toBe("Success");
    expect(Object.keys(resources).sort()).toEqual([...logicalIds].sort());
    for (const [id, entry] of Object.entries(resources)) {
      expect(entry.Type).toBe("GCP.IAM.ServiceAccount");
      expect(entry.LogicalId).toBe(id);
      expect(entry.FQN).toBe(id);
      expect(entry.Namespace).toBeUndefined();
    }
  });

  test("never adopts an account, even under an ambient adopt policy", async () => {
    const stage = scope(1878).environment_id;
    const { exit, resources } = await evaluate(
      declarePreviewEnvironmentAccounts(1878).pipe(
        adopt(true),
        Effect.provideService(Alchemy.Stage, stage)
      ),
      { name: previewEnvironmentState.stack, stage }
    );
    expect(exit._tag).toBe("Success");
    expect(Object.keys(resources).sort()).toEqual([...logicalIds].sort());
    for (const entry of Object.values(resources)) {
      expect(entry.Adopt).toBe(false);
    }
  });

  test("names each account canonically in the explicit sandbox project", async () => {
    const env = scope(1878);
    const ids = accountIds(1878);
    const { resources } = await declare(1878);
    expect(env.project).toBe("deskohub-workspace-sandbox");
    for (const [role, logicalId] of Object.entries(previewAccountLogicalIds)) {
      expect(resources[logicalId]?.Props).toEqual({
        project: env.project,
        accountId: ids[role],
      });
      expect(ids[role]).toStartWith(`${env.environment_id}-`);
    }
  });

  test("returns the environment's resources and the declared accounts by role", async () => {
    const { exit, resources } = await declare(1878);
    if (!Exit.isSuccess(exit)) throw new Error("declaration failed");
    expect(exit.value.resources).toEqual(scope(1878));
    expect<ReadonlyArray<string>>(Object.keys(exit.value.accounts)).toEqual(
      roles
    );
    for (const role of roles) {
      expect<unknown>(exit.value.accounts[role]).toBe(
        resources[previewAccountLogicalIds[role]]
      );
    }
  });

  test("names the maximum PR number's accounts within provider limits", async () => {
    const ids = accountIds(maximumPrNumber);
    const { exit, resources } = await declare(maximumPrNumber);
    expect(exit._tag).toBe("Success");
    expect(declaredAccountIds({ exit, resources }).sort()).toEqual(
      Object.values(ids).sort()
    );
    for (const accountId of Object.values(ids)) {
      expect(accountId.length).toBeLessThanOrEqual(30);
    }
  });

  test("keeps concurrent sibling PRs' accounts disjoint", async () => {
    const [first, second] = await Promise.all([declare(1878), declare(1879)]);
    expect(first.exit._tag).toBe("Success");
    expect(second.exit._tag).toBe("Success");
    expect(Object.keys(second.resources).sort()).toEqual(
      Object.keys(first.resources).sort()
    );
    expect(declaredAccountIds(first).sort()).toEqual(
      Object.values(accountIds(1878)).sort()
    );
    expect(declaredAccountIds(second).sort()).toEqual(
      Object.values(accountIds(1879)).sort()
    );
    const firstIds = new Set(declaredAccountIds(first));
    for (const accountId of declaredAccountIds(second)) {
      expect(firstIds.has(accountId)).toBe(false);
    }
  });

  test("refuses a mismatched stack even when the stage service matches", async () => {
    const stage = scope(1878).environment_id;
    for (const stack of [
      { name: "OtherStack", stage },
      {
        name: previewEnvironmentState.stack,
        stage: scope(1879).environment_id,
      },
    ]) {
      const { exit, resources } = await declare(1878, stage, stack);
      expect(exit._tag).toBe("Failure");
      expect(resources).toEqual({});
    }
  });

  test("declares nothing outside the PR's own stage", async () => {
    for (const stage of [
      scope(1879).environment_id,
      "preview",
      "sandbox",
      `${scope(1878).environment_id}-x`,
      "",
    ]) {
      const { exit, resources } = await declare(1878, stage);
      expect(exit._tag).toBe("Failure");
      expect(resources).toEqual({});
    }
  });

  test("refuses a PR number the environment cannot be named for", async () => {
    for (const prNumber of [
      0,
      -1,
      1.5,
      maximumPrNumber + 1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      // A fallback to PR 1 would pass both stack and stage checks.
      const stage = scope(1).environment_id;
      const { exit, resources } = await declare(prNumber, stage, {
        name: previewEnvironmentState.stack,
        stage,
      });
      expect(exit._tag).toBe("Failure");
      expect(resources).toEqual({});
    }
  });
});
