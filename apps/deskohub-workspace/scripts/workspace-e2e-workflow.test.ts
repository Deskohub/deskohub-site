import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { Schema } from "effect";
import { readJsonFile } from "@/shared/testing/json-file.test-utils";
import { reviewScreenshotsEnabled } from "../e2e/e2e-env";
import { makeTestE2EEnvironment } from "../e2e/e2e-env.test-fixture";
import {
  unlimitedPassAutoRenewalCaseId,
  workspaceE2ENonPaymentCaseIds,
} from "../e2e/playwright-checkout/case-catalog";
import { runCommand } from "./shared/command";
import {
  evaluateWorkflowValue,
  findStepByName,
  parseCompositeAction,
  parseWorkflow,
  type WorkflowExpressionContext,
  type WorkflowStep,
  workflowExpressionBoolean,
  workflowExpressionString,
  workflowStepNames,
} from "./shared/workflow-contract";

const StringList = Schema.Array(Schema.String);

/** The parts of the serialized checkout Playwright config these cases assert on. */
const PlaywrightCheckoutConfig = Schema.Struct({
  outputDir: Schema.optionalKey(Schema.String),
  projects: Schema.Array(
    Schema.Struct({
      name: Schema.optionalKey(Schema.String),
      dependencies: Schema.optionalKey(StringList),
      teardown: Schema.optionalKey(Schema.String),
      testDir: Schema.optionalKey(Schema.String),
      workers: Schema.optionalKey(Schema.Unknown),
    })
  ),
  workers: Schema.Number,
});
type PlaywrightCheckoutConfig = typeof PlaywrightCheckoutConfig.Type;

/** The parts of the serialized instant-navigation Playwright config these cases assert on. */
const PlaywrightInstantNavigationConfig = Schema.Struct({
  outputDir: Schema.optionalKey(Schema.String),
  testDir: Schema.optionalKey(Schema.String),
});

// The real Playwright configs are executed (not text-scanned) and their
// resolved structure is asserted on. They run in a child process because the
// configs resolve their browser executable with a top-level await, which
// bun's test runner does not settle reliably across multiple entry files.
const loadPlaywrightConfigStructure = async <S extends Schema.Decoder<unknown>>(
  configModule: string,
  structure: S
): Promise<S["Type"]> => {
  const result = await runCommand(
    [
      process.execPath,
      "-e",
      `const config = (await import(${JSON.stringify(configModule)})).default; console.log(JSON.stringify(config));`,
    ],
    { cwd: resolve(import.meta.dir, ".."), timeoutMs: 15_000 }
  );
  if (result.timedOut) {
    throw new Error("actual Playwright config loader timed out");
  }
  if (result.signalCode !== null) {
    throw new Error("actual Playwright config loader was interrupted");
  }
  if (result.exitCode !== 0) {
    throw new Error(
      `actual Playwright config loader exited with status ${result.exitCode}`
    );
  }
  let serialized: unknown;
  try {
    serialized = JSON.parse(result.stdout);
  } catch {
    throw new Error("actual Playwright config loader emitted invalid JSON");
  }
  return Schema.decodeUnknownSync(structure)(serialized);
};

let cachedConfigStructure: Promise<PlaywrightCheckoutConfig> | undefined;
const playwrightConfigStructure = (): Promise<PlaywrightCheckoutConfig> => {
  cachedConfigStructure ??= loadPlaywrightConfigStructure(
    "./playwright.e2e.config",
    PlaywrightCheckoutConfig
  );
  return cachedConfigStructure;
};

const workflowPath = resolve(
  import.meta.dir,
  "../../../.github/workflows/workspace-e2e.yml"
);
const doc = parseWorkflow(workflowPath);
const productionWorkflowPath = resolve(
  import.meta.dir,
  "../../../.github/workflows/deploy-workspace-production.yml"
);

const productionDoc = parseWorkflow(productionWorkflowPath);
const bunReleaseCacheDoc = parseWorkflow(
  resolve(import.meta.dir, "../../../.github/workflows/bun-release-cache.yml")
);
const setupBunAction = parseCompositeAction(
  resolve(import.meta.dir, "../../../.github/actions/setup-bun/action.yml")
);
const playwrightWebKitCacheDoc = parseWorkflow(
  resolve(
    import.meta.dir,
    "../../../.github/workflows/playwright-webkit-cache.yml"
  )
);
const restorePlaywrightWebKitAction = parseCompositeAction(
  resolve(
    import.meta.dir,
    "../../../.github/actions/restore-playwright-webkit/action.yml"
  )
);
const workflowDispatchInputs = doc.on?.workflow_dispatch?.inputs;
// Format-insensitive view of the parsed workflow used for document-level
// token presence/absence checks; assertions never touch raw file text.
const serializedWorkflow = JSON.stringify(doc);
const serializedProductionWorkflow = JSON.stringify(productionDoc);
const stepNames = workflowStepNames(doc);
const allSteps = Object.values(doc.jobs).flatMap((job) => job.steps ?? []);
const testJob = doc.jobs["test-e2e"];
const fillJob = doc.jobs["fill-bun-package-cache"];
const cacheMode = (job: string) =>
  doc.jobs[job]?.["cache-mode"] ?? doc["cache-mode"];

const stepByName = (name: string): WorkflowStep => {
  const step = findStepByName(doc, name);
  if (step === undefined) throw new Error(`workflow has no step "${name}"`);
  return step;
};

const stepsBetweenNames = (
  fromName: string,
  toName?: string
): readonly WorkflowStep[] => {
  const from = allSteps.findIndex((step) => step.name === fromName);
  const to =
    toName === undefined
      ? allSteps.length
      : allSteps.findIndex((step) => step.name === toName);
  expect(from).toBeGreaterThanOrEqual(0);
  return allSteps.slice(from, to);
};

const TurboConfig = Schema.Struct({
  globalEnv: Schema.optionalKey(StringList),
  globalPassThroughEnv: Schema.optionalKey(StringList),
  tasks: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        env: Schema.optionalKey(StringList),
        passThroughEnv: Schema.optionalKey(StringList),
      })
    )
  ),
});
type TurboConfig = typeof TurboConfig.Type;

const E2ETaskTurboConfig = Schema.Struct({
  tasks: Schema.Struct({
    "test:e2e": Schema.Struct({ passThroughEnv: StringList }),
  }),
});

const turboEnvEntryMatches = (entry: string, name: string) =>
  entry.endsWith("*") ? name.startsWith(entry.slice(0, -1)) : entry === name;

/**
 * Every Turborepo env list, global or per task, that would hand the named
 * variable to a task, including wildcard entries.
 */
const turboSecretExposures = (
  configs: Readonly<Record<string, TurboConfig>>,
  name: string
) =>
  Object.entries(configs).flatMap(([label, turbo]) => {
    const lists: [string, readonly string[] | undefined][] = [
      ["globalEnv", turbo.globalEnv],
      ["globalPassThroughEnv", turbo.globalPassThroughEnv],
      ...Object.entries(turbo.tasks ?? {}).flatMap(
        ([task, definition]): [string, readonly string[] | undefined][] => [
          [`tasks.${task}.env`, definition.env],
          [`tasks.${task}.passThroughEnv`, definition.passThroughEnv],
        ]
      ),
    ];
    return lists
      .filter(([, entries]) =>
        (entries ?? []).some((entry) => turboEnvEntryMatches(entry, name))
      )
      .map(([path]) => `${label} ${path}`);
  });

const trackedTurboExposures = (name: string) =>
  turboSecretExposures(
    {
      app: readJsonFile(TurboConfig, resolve(import.meta.dir, "../turbo.json")),
      root: readJsonFile(
        TurboConfig,
        resolve(import.meta.dir, "../../../turbo.json")
      ),
    },
    name
  );

const projectByName = (config: PlaywrightCheckoutConfig, name: string) =>
  config.projects.find((project) => project.name === name);

// Checkout case projects.
const checkoutCaseProjectNames = ["checkout-cases"];

// The screenshot opt-ins read only these contexts; any other path throws.
const screenshotOptInContexts = ["github", "inputs"];

const repositoryDispatchContext = (): WorkflowExpressionContext => ({
  contexts: screenshotOptInContexts,
  values: new Map([
    ["github.event_name", workflowExpressionString("repository_dispatch")],
    ["inputs.payment_provider", workflowExpressionString("")],
  ]),
});

// A manual dispatch fills omitted inputs from their declared defaults and
// passes boolean inputs as booleans.
const workflowDispatchContext = (
  inputs: Readonly<Record<string, boolean>>
): WorkflowExpressionContext => {
  const values = new Map([
    ["github.event_name", workflowExpressionString("workflow_dispatch")],
  ]);
  for (const [name, input] of Object.entries(workflowDispatchInputs ?? {})) {
    if (input.default !== undefined) {
      values.set(
        `inputs.${name}`,
        input.type === "boolean"
          ? workflowExpressionBoolean(String(input.default) === "true")
          : workflowExpressionString(String(input.default))
      );
    }
  }
  for (const [name, value] of Object.entries(inputs)) {
    values.set(`inputs.${name}`, workflowExpressionBoolean(value));
  }
  return { contexts: screenshotOptInContexts, values };
};

describe("workspace E2E workflow", () => {
  test("considers only the typed manual draft Preview input", () => {
    expect(workflowDispatchInputs?.allow_draft_preview).toMatchObject({
      default: false,
      type: "boolean",
    });
    const expression = String(
      stepByName("Resolve eligible PR and immutable preview").env
        ?.ALLOW_DRAFT_PREVIEW ?? ""
    );
    const manual = workflowDispatchContext({ allow_draft_preview: true });
    const stringFalse = new Map(manual.values);
    stringFalse.set(
      "inputs.allow_draft_preview",
      workflowExpressionString("false")
    );
    const automation = repositoryDispatchContext();
    const automationValues = new Map(automation.values);
    automationValues.set(
      "inputs.allow_draft_preview",
      workflowExpressionBoolean(true)
    );

    expect(evaluateWorkflowValue(expression, manual)).toBe("true");
    for (const context of [
      workflowDispatchContext({}),
      workflowDispatchContext({ allow_draft_preview: false }),
      { ...manual, values: stringFalse },
      { ...automation, values: automationValues },
    ]) {
      expect(evaluateWorkflowValue(expression, context)).toBe("false");
    }
  });

  test("runs draft Preview evidence without writing merge-gate statuses", () => {
    const draftEvidence =
      "needs.resolve-target.outputs.draft_preview != 'true'";
    expect(testJob?.if).not.toContain("draft_preview");
    expect(testJob?.concurrency?.group).toContain(
      "outputs.draft_preview == 'true' && '-draft-preview'"
    );
    for (const name of [
      "Publish allocation status",
      "Publish pending commit status",
    ]) {
      expect(stepByName(name).if).toContain(draftEvidence);
    }
    for (const job of ["publish-final-status", "publish-status-without-run"]) {
      expect(doc.jobs[job]?.if).toContain(draftEvidence);
    }
  });

  test.each([
    ["true", "false"],
    ["", "true"],
  ])(
    "confirms backend preview proof for draft admission %s only when ready",
    (draftPreview, expected) => {
      const condition = doc.jobs["confirm-backend-preview"]?.if;
      expect(
        evaluateWorkflowValue(`\${{ ${condition} }}`, {
          contexts: ["github", "needs"],
          values: new Map([
            ["github.repository_id", workflowExpressionString("1015951989")],
            ["github.ref", workflowExpressionString("refs/heads/main")],
            ["github.ref_protected", workflowExpressionBoolean(true)],
            [
              "needs.resolve-target.outputs.backend_preview",
              workflowExpressionString("true"),
            ],
            [
              "needs.resolve-target.outputs.draft_preview",
              workflowExpressionString(draftPreview),
            ],
            [
              "needs.resolve-backend-preview.result",
              workflowExpressionString("success"),
            ],
            ["needs.test-e2e.result", workflowExpressionString("success")],
          ]),
        })
      ).toBe(expected);
    }
  );

  test.each([
    ["repository_dispatch", undefined, undefined, "nexi"],
    ["repository_dispatch", undefined, "mock", "mock"],
    ["repository_dispatch", undefined, "fallback", "fallback"],
    ["workflow_dispatch", undefined, "mock", "mock"],
    ["workflow_dispatch", "mock", "nexi", "mock"],
    ["workflow_dispatch", "nexi", "mock", "nexi"],
    ["workflow_dispatch", "fallback", "nexi", "fallback"],
  ] as const)(
    "selects the expected payment provider for the trigger",
    (event, manualProvider, configuredProvider, expected) => {
      const { contexts, values } =
        event === "repository_dispatch"
          ? repositoryDispatchContext()
          : workflowDispatchContext({});
      const providerValues = new Map(values);
      if (manualProvider) {
        providerValues.set(
          "inputs.payment_provider",
          workflowExpressionString(manualProvider)
        );
      }
      if (configuredProvider) {
        providerValues.set(
          "vars.WORKSPACE_E2E_PAYMENT_PROVIDER",
          workflowExpressionString(configuredProvider)
        );
      }
      const provider = evaluateWorkflowValue(
        testJob?.env?.WORKSPACE_E2E_PAYMENT_PROVIDER ?? "",
        {
          contexts: [...contexts, "vars"],
          values: providerValues,
        }
      );

      expect(provider).toBe(expected);
    }
  );

  test("keeps the atomic allocator isolated from exact-SHA test code", () => {
    const tokenCheckouts = allSteps.filter((step) =>
      (step.uses ?? "").startsWith("actions/checkout")
    );
    expect(tokenCheckouts.length).toBeGreaterThan(0);
    for (const checkout of tokenCheckouts) {
      expect(checkout.with?.["persist-credentials"]).toBe(false);
    }

    // The coordinator database credential reaches the allocation action only.
    const coordinatorSecretSteps = allSteps.filter((step) =>
      JSON.stringify(step).includes(
        "secrets.WORKSPACE_E2E_COORDINATOR_DATABASE_URL"
      )
    );
    expect(coordinatorSecretSteps.length).toBeGreaterThan(0);
    for (const step of coordinatorSecretSteps) {
      expect(step.uses).toEndWith("/.github/actions/workspace-e2e-allocation");
    }

    const staleCleanup = JSON.stringify(
      stepsBetweenNames(
        "Reconcile stale Workspace E2E reservations",
        "Validate aggregate Dotypos capacity"
      )
    );
    expect(
      staleCleanup.includes("secrets.WORKSPACE_E2E_DOTYPOS_CLIENT_SECRET")
    ).toBe(true);
    expect(staleCleanup.includes("secrets.DOTYPOS_CLIENT_SECRET")).toBe(false);
    expect(
      staleCleanup.includes("WORKSPACE_E2E_PROVIDER_PERMIT_DATABASE_URL")
    ).toBe(false);
    expect(
      staleCleanup.includes("WORKSPACE_E2E_PROVIDER_PERMIT_REQUIRED")
    ).toBe(false);

    const capacity = JSON.stringify(
      stepsBetweenNames(
        "Validate aggregate Dotypos capacity",
        "Verify hosted browser runtime"
      )
    );
    expect(
      capacity.includes("WORKSPACE_E2E_PROVIDER_PERMIT_DATABASE_URL")
    ).toBe(false);
    expect(capacity.includes("WORKSPACE_E2E_PROVIDER_PERMIT_REQUIRED")).toBe(
      false
    );
  });

  test("grants each job only the token permissions it needs", () => {
    // Target resolution inherits the read-only default: it reads deployments
    // and their statuses to bind the exact-SHA preview, and the eligible PR.
    expect(doc.permissions).toEqual({
      contents: "read",
      deployments: "read",
      "pull-requests": "read",
      statuses: "read",
    });
    // Only the jobs that publish commit statuses opt into write access. A job
    // left undefined here must inherit the read-only default.
    expect(
      Object.fromEntries(
        Object.entries(doc.jobs).map(([name, job]) => [name, job.permissions])
      )
    ).toEqual({
      "resolve-target": undefined,
      "resolve-backend-preview": { contents: "read", deployments: "read" },
      // Reads the exact-SHA checkout and saves the Bun package cache.
      "fill-bun-package-cache": { contents: "read" },
      "test-e2e": {
        actions: "read",
        contents: "read",
        "pull-requests": "read",
        statuses: "write",
      },
      "test-nightly-e2e": {
        actions: "read",
        contents: "read",
        "pull-requests": "read",
        "id-token": "write",
      },
      // Cancels only its own run, and runs no exact-SHA code.
      "cancel-superseded-run": { actions: "write", "pull-requests": "read" },
      "confirm-backend-preview": { contents: "read" },
      "publish-final-status": {
        contents: "read",
        deployments: "read",
        "pull-requests": "read",
        statuses: "write",
      },
      "publish-status-without-run": {
        contents: "read",
        deployments: "read",
        "pull-requests": "read",
        statuses: "write",
      },
    });
  });

  test("migrates the resolved preview before capacity checks and browser setup", () => {
    const steps = testJob.steps ?? [];
    const resolveIndex = steps.findIndex(
      (step) => step.name === "Resolve Neon branch backing the preview"
    );
    const migrateIndex = steps.findIndex(
      (step) => step.name === "Migrate preview database"
    );
    const staleCleanupIndex = steps.findIndex(
      (step) => step.name === "Reconcile stale Workspace E2E reservations"
    );
    const capacityIndex = steps.findIndex(
      (step) => step.name === "Validate aggregate Dotypos capacity"
    );
    const browserIndex = steps.findIndex(
      (step) => step.name === "Verify hosted browser runtime"
    );
    const migration = stepByName("Migrate preview database");
    const runIndex = steps.findIndex(
      (step) => step.name === "Run checkout E2E"
    );

    expect(testJob.needs).toEqual([
      "resolve-target",
      "fill-bun-package-cache",
      "resolve-backend-preview",
    ]);
    expect(resolveIndex).toBeGreaterThanOrEqual(0);
    expect(migrateIndex).toBeGreaterThan(resolveIndex);
    expect(staleCleanupIndex).toBeGreaterThan(migrateIndex);
    expect(capacityIndex).toBeGreaterThan(migrateIndex);
    expect(browserIndex).toBeGreaterThan(migrateIndex);
    expect(runIndex).toBeGreaterThan(migrateIndex);
    // A failed migration must stop the run instead of testing a stale schema.
    expect(migration.if).toBe(
      "needs.resolve-target.outputs.recover_unlimited_run == ''"
    );
    expect(migration["continue-on-error"]).toBeUndefined();
  });

  test("validates the backend generation in trusted code before the pilot migrates", () => {
    const gate = doc.jobs["resolve-backend-preview"];
    expect(gate?.needs).toBe("resolve-target");
    expect(gate?.if).toContain("github.ref_protected");
    expect(gate?.environment).toBe("workspace-backend-preview-e2e");
    expect(gate?.env?.PR_NUMBER).toBe(
      `\${{ needs.resolve-target.outputs.pr_number }}`
    );
    const steps = gate?.steps ?? [];
    expect(steps[0]?.with?.ref).toBe(`\${{ github.workflow_sha }}`);
    for (const key of [
      "VERCEL_CLIENT_ID",
      "VERCEL_CLIENT_SECRET",
      "VERCEL_INSTALLATION_ID",
    ]) {
      const secret = `WORKSPACE_BACKEND_PREVIEW_${key}`;
      expect(steps[1]?.env?.[key]).toBe(`\${{ secrets.${secret} }}`);
      for (const [name, job] of Object.entries(doc.jobs)) {
        if (name !== "resolve-backend-preview") {
          expect(JSON.stringify(job)).not.toContain(secret);
        }
      }
    }
    expect(JSON.stringify(doc)).not.toContain(
      "WORKSPACE_BACKEND_PREVIEW_VERCEL_TOKEN"
    );
    expect(JSON.stringify(gate)).not.toContain("WORKSPACE_E2E_BASE_URL");
    const testSteps = testJob?.steps ?? [];
    const binding = testSteps.indexOf(
      stepByName("Verify the backend generation under the preview lease")
    );
    expect(binding).toBeGreaterThan(
      testSteps.indexOf(stepByName("Resolve Neon branch backing the preview"))
    );
    expect(binding).toBeLessThan(
      testSteps.indexOf(stepByName("Migrate preview database"))
    );
  });

  test("passes pilot proof only to the trusted status publishers", () => {
    const confirmation = doc.jobs["confirm-backend-preview"];
    expect(confirmation?.needs).toEqual([
      "resolve-target",
      "resolve-backend-preview",
      "test-e2e",
    ]);
    expect(confirmation?.if).toContain("github.ref_protected");
    expect(confirmation?.if).toContain("needs.test-e2e.result == 'success'");
    expect(confirmation?.name).toContain(
      "needs.resolve-backend-preview.outputs.proof"
    );
    expect(confirmation?.steps?.[0]?.with?.ref).toBe(
      `\${{ github.workflow_sha }}`
    );
    const final = stepByName("Publish final commit status");
    const withoutRun = stepByName("Publish status without an E2E run");
    for (const publisher of [final, withoutRun]) {
      expect(publisher.env?.PILOT_PR_NUMBER).toBe(
        `\${{ vars.WORKSPACE_BACKEND_PREVIEW_PR }}`
      );
    }
    expect(final.env?.BACKEND_PREVIEW_REQUIRED).toBe(
      `\${{ needs.resolve-target.outputs.backend_preview }}`
    );
    expect(final.env?.STATUS_STATE).toContain(
      "needs.confirm-backend-preview.result == 'success'"
    );
    expect(final.env?.TARGET_URL_DIGEST).toBeUndefined();
    expect(withoutRun.env?.BACKEND_PREVIEW_REQUIRED).toBeUndefined();
    expect(JSON.stringify(testJob)).not.toContain("TARGET_URL_DIGEST");
  });

  test("classifies the synthetic main account only after a failed E2E run", () => {
    const uploadIndex = allSteps.findIndex((step) =>
      (step.uses ?? "").startsWith("actions/upload-artifact@")
    );
    const diagnosticIndex = allSteps.findIndex(
      (step) => step.name === "Classify synthetic main account state"
    );
    const releaseIndex = allSteps.findIndex(
      (step) => step.name === "Release date shard"
    );
    expect(diagnosticIndex).toBeGreaterThan(uploadIndex);
    expect(diagnosticIndex).toBeLessThan(releaseIndex);

    const diagnostic = stepByName("Classify synthetic main account state");
    const diagnosticEnv = JSON.stringify(diagnostic.env);
    expect(diagnostic.if).toBe(
      "failure() && needs.resolve-target.outputs.recover_unlimited_run == ''"
    );
    expect(diagnostic["continue-on-error"]).toBe(true);
    expect(diagnosticEnv.includes("WORKSPACE_E2E_RESEND_API_KEY")).toBe(false);
    expect(diagnosticEnv.includes("WORKSPACE_E2E_PROVIDER_PERMIT")).toBe(false);
    expect(
      diagnosticEnv.includes("WORKSPACE_E2E_COORDINATOR_DATABASE_URL")
    ).toBe(false);
  });

  test("carries passed tests between attempts only through the workflow commit's script", () => {
    const steps = testJob?.steps ?? [];
    const coordinator = stepByName("Checkout workflow actions");
    const restore = stepByName("Restore passed tests of the previous attempt");
    const run = stepByName("Run checkout E2E");
    const record = stepByName("Record which tests have passed");
    const keep = stepByName("Keep passed tests for the next attempt");

    const script = `node ${coordinator.with?.path}/.github/actions/workspace-e2e-progress/index.mjs`;
    expect(restore.run).toBe(`${script} restore`);
    expect(record.run).toBe(`${script} record`);
    // Both bind the results to the same facts. Only the download needs a token.
    const { GH_TOKEN, RESOLVED_ATTEMPT, ...binding } = restore.env ?? {};
    expect(GH_TOKEN).toBeDefined();
    expect(RESOLVED_ATTEMPT).toBeDefined();
    expect(record.env).toEqual({
      ...binding,
      RUN_OUTCOME: `\${{ steps.run-e2e.outcome || 'skipped' }}`,
    });
    expect(String(coordinator.with?.["sparse-checkout"])).toContain(
      ".github/actions/workspace-e2e-progress"
    );
    expect(steps.indexOf(restore)).toBeGreaterThan(steps.indexOf(coordinator));
    expect(steps.indexOf(restore)).toBeLessThan(steps.indexOf(run));
    // Nothing of the target may run between the tests and their recording.
    expect(steps.indexOf(record)).toBe(steps.indexOf(run) + 1);
    expect(steps.indexOf(keep)).toBe(steps.indexOf(record) + 1);

    // A failed attempt is the one worth recording, and recording can fail it.
    for (const step of [record, keep]) {
      expect(step.if).toBe(
        "always() && steps.restore-progress.outcome == 'success'"
      );
      expect(step["continue-on-error"]).toBeUndefined();
    }
    // The name ties the results to one attempt of this run.
    expect(keep.with?.name).toBe(
      `workspace-e2e-progress-\${{ github.run_id }}-\${{ github.run_attempt }}`
    );
    expect(doc.jobs["resolve-target"]?.outputs?.resolved_attempt).toBe(
      `\${{ github.run_attempt }}`
    );
  });

  test("starts nightly and Unlimited recovery runs from zero", () => {
    expect(stepByName("Restore passed tests of the previous attempt").if).toBe(
      "needs.resolve-target.outputs.nightly != 'true' && needs.resolve-target.outputs.recover_unlimited_run == ''"
    );
  });

  test("keeps Unlimited pass ownership journals out of failure artifacts", () => {
    const failureUpload = allSteps.find(
      (step) =>
        step.if === "failure()" &&
        step.uses?.startsWith("actions/upload-artifact@")
    );
    const exclusions = String(failureUpload?.with?.path)
      .split("\n")
      .filter((path) => path.startsWith("!"))
      .map((path) => new Bun.Glob(path.slice(1)));
    for (const directory of ["account-journals", "cleanup-journals"]) {
      const journal = `apps/deskohub-workspace/e2e-artifacts/checkout/${directory}/${unlimitedPassAutoRenewalCaseId}.json`;
      for (const path of [journal, `${journal}.123.synthetic-id.tmp`]) {
        expect(exclusions.some((glob) => glob.match(path))).toBe(true);
      }
    }
  });

  test("places cancellation only on the job for an eligible preview", () => {
    // A late event for an older head or a skip resolves ineligible or never
    // reaches the E2E job, so cancellation lives on that job alone, after
    // eligibility.
    expect(doc.concurrency).toBeUndefined();
    expect(testJob.if).toContain(
      "needs.resolve-target.outputs.eligible == 'true'"
    );
    expect(testJob.if).toContain(
      "needs.resolve-target.outputs.deployment == 'success'"
    );
    for (const [name, job] of Object.entries(doc.jobs)) {
      if (name === "test-e2e") continue;
      if (name === "test-nightly-e2e") {
        expect(job.concurrency).toEqual({
          group: "workspace-e2e-nightly-workers",
          "cancel-in-progress": false,
        });
        expect(job.if).toContain("github.ref_protected");
        expect(job.if).toContain("outputs.nightly == 'true'");
        expect(job.steps).toEqual(testJob.steps);
        expect(job.environment).toBe("workspace-nightly-e2e");
        continue;
      }
      if (
        name === "publish-final-status" ||
        name === "publish-status-without-run"
      ) {
        expect(job.concurrency?.["cancel-in-progress"]).toBe(false);
        expect(job.concurrency?.group).toBe(
          `workspace-e2e-status-\${{ needs.resolve-target.outputs.pr_number }}-\${{ needs.resolve-target.outputs.sha }}`
        );
      } else {
        expect(job.concurrency).toBeUndefined();
      }
    }
  });

  test("holds a date-shard lease while checkout E2E runs", () => {
    const targetCheckoutIndex = stepNames.indexOf("Checkout exact target");
    const coordinatorCheckoutIndex = stepNames.indexOf(
      "Checkout workflow actions"
    );
    const leaseIndex = stepNames.indexOf("Lease an available date shard");
    const runIndex = stepNames.indexOf("Run checkout E2E");
    const releaseIndex = stepNames.indexOf("Release date shard");

    expect(targetCheckoutIndex).toBeLessThan(coordinatorCheckoutIndex);
    expect(coordinatorCheckoutIndex).toBeLessThan(leaseIndex);
    expect(leaseIndex).toBeLessThan(runIndex);
    expect(runIndex).toBeLessThan(releaseIndex);
  });

  test("fences nightly workers and checks pending work under the preview lease", () => {
    const verifyName = "Verify the immutable nightly preview";
    const preflightName = "Fence previous nightly workers before migration";
    const fenceName = "Fence nightly workers before releasing the database";
    expect(stepNames.indexOf("Lease an available date shard")).toBeLessThan(
      stepNames.indexOf(verifyName)
    );
    expect(stepNames.indexOf(verifyName)).toBeLessThan(
      stepNames.indexOf("Resolve Neon branch backing the preview")
    );
    expect(stepByName(verifyName).run).toContain(
      'git/ref/heads/$PREVIEW_BRANCH"'
    );
    expect(stepByName(verifyName).run).toContain(
      '[[ "$branch_sha" != "$TARGET_SHA" ]]'
    );
    expect(stepNames.indexOf("Lease an available date shard")).toBeLessThan(
      stepNames.indexOf(preflightName)
    );
    expect(stepNames.indexOf(preflightName)).toBeLessThan(
      stepNames.indexOf("Migrate preview database")
    );
    expect(stepByName(preflightName).run).toContain(
      "nightly-workers.ts check-queue"
    );
    expect(stepNames.indexOf("Run checkout E2E")).toBeLessThan(
      stepNames.indexOf(fenceName)
    );
    expect(stepNames.indexOf(fenceName)).toBeLessThan(
      stepNames.indexOf("Release date shard")
    );
    expect(stepByName(fenceName).if).toContain("always()");
    expect(stepByName("Release date shard").if).toContain(
      "steps.fence-nightly-workers.outcome == 'success'"
    );
  });

  test("builds the nightly worker image without attestations", () => {
    const deploy = stepByName(
      "Deploy exact-SHA nightly workers under the database lease"
    );

    expect(deploy.run).toMatch(
      /docker buildx build(?:[^\n]*\\\n)*[^\n]*--provenance=false\b/
    );
    expect(deploy.run).toMatch(
      /docker buildx build(?:[^\n]*\\\n)*[^\n]*--sbom=false\b/
    );
  });

  test("passes allocated shard and provider coordination through Turborepo", () => {
    const turbo = readJsonFile(
      E2ETaskTurboConfig,
      resolve(import.meta.dir, "../../../turbo.json")
    );
    const environment = turbo.tasks["test:e2e"].passThroughEnv;

    expect(environment).toContain("WORKSPACE_E2E_ALLOCATION_SHARD");
    expect(environment).toContain("GITHUB_STEP_SUMMARY");
    expect(environment).toContain("WORKSPACE_E2E_PROGRESS_DIR");
    expect(environment).toContain("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH");
    expect(environment).toContain("WORKSPACE_E2E_PROVIDER_PERMIT_DATABASE_URL");
    expect(environment).toContain("WORKSPACE_E2E_PROVIDER_PERMIT_REQUIRED");
    expect(environment).toContain("WORKSPACE_E2E_VERCEL_TOKEN");
    expect(environment).toContain("WORKSPACE_E2E_VERCEL_PROJECT");
    expect(environment).toContain("WORKSPACE_E2E_BETTER_AUTH_SECRETS");
    expect(environment).toContain("WORKSPACE_E2E_FLOWS");
    expect(environment).toContain("WORKSPACE_E2E_REVIEW_SCREENSHOTS");
    expect(environment).toContain("WORKSPACE_E2E_UNLIMITED_REVIEW_LOCALE");
    expect(environment).toContain("WORKSPACE_E2E_CAMPAIGN_REVIEW_SCREENSHOTS");
    expect(environment).not.toContain("WORKSPACE_E2E_RESEND_API_KEY");
  });

  test("declares both screenshot opt-ins as optional, off-by-default flags", () => {
    for (const input of ["review_screenshots", "campaign_screenshots"]) {
      expect(workflowDispatchInputs?.[input]).toMatchObject({
        required: false,
        default: false,
        type: "boolean",
      });
    }
  });

  test("sends the locale only for a manual Unlimited screenshot run", () => {
    expect(workflowDispatchInputs?.unlimited_review_locale).toMatchObject({
      default: "en-US",
      options: ["en-US", "cs-CZ"],
      type: "choice",
    });
    const expression = String(
      stepByName("Run checkout E2E").env
        ?.WORKSPACE_E2E_UNLIMITED_REVIEW_LOCALE ?? ""
    );
    const optIn = workflowDispatchContext({
      include_unlimited_pass_auto_renewal: true,
      review_screenshots: true,
    });
    expect(evaluateWorkflowValue(expression, optIn)).toBe("en-US");
    const czech = new Map(optIn.values);
    czech.set(
      "inputs.unlimited_review_locale",
      workflowExpressionString("cs-CZ")
    );
    expect(evaluateWorkflowValue(expression, { ...optIn, values: czech })).toBe(
      "cs-CZ"
    );
    for (const context of [
      repositoryDispatchContext(),
      workflowDispatchContext({}),
      workflowDispatchContext({ review_screenshots: true }),
      workflowDispatchContext({ include_unlimited_pass_auto_renewal: true }),
    ]) {
      expect(evaluateWorkflowValue(expression, context)).toBe("");
    }
  });

  test.each([
    {
      event: "a Vercel deployment dispatch",
      context: repositoryDispatchContext(),
      review: false,
      campaign: false,
    },
    {
      event: "a manual dispatch with default inputs",
      context: workflowDispatchContext({}),
      review: false,
      campaign: false,
    },
    {
      event: "a manual dispatch asking for review screenshots",
      context: workflowDispatchContext({ review_screenshots: true }),
      review: true,
      campaign: false,
    },
    {
      event: "a manual dispatch asking for campaign screenshots",
      context: workflowDispatchContext({ campaign_screenshots: true }),
      review: false,
      campaign: true,
    },
    {
      event: "a manual dispatch asking for both",
      context: workflowDispatchContext({
        campaign_screenshots: true,
        review_screenshots: true,
      }),
      review: true,
      campaign: true,
    },
  ])(
    "captures only the requested screenshots for $event",
    ({ context, review, campaign }) => {
      const stepEnvironment = stepByName("Run checkout E2E").env ?? {};
      const environment = makeTestE2EEnvironment(
        Object.fromEntries(
          [
            "WORKSPACE_E2E_REVIEW_SCREENSHOTS",
            "WORKSPACE_E2E_CAMPAIGN_REVIEW_SCREENSHOTS",
          ].map((name) => {
            const value = stepEnvironment[name];
            if (value === undefined) {
              throw new Error(`Run checkout E2E sets no ${name} expression`);
            }
            return [name, evaluateWorkflowValue(String(value), context)];
          })
        )
      );

      expect(reviewScreenshotsEnabled(environment)).toBe(review);
      expect(
        environment.WORKSPACE_E2E_CAMPAIGN_REVIEW_SCREENSHOTS === "true"
      ).toBe(campaign);
    }
  );

  test("generates the Igloohome client before Workspace E2E startup", async () => {
    const result = await runCommand(
      [
        process.execPath,
        "turbo",
        "run",
        "test:e2e",
        "--filter=deskohub-workspace",
        "--dry=json",
      ],
      {
        cwd: resolve(import.meta.dir, "../../../"),
        env: { ...process.env, TURBO_UI: "false" },
      }
    );

    expect(result.exitCode).toBe(0);
    const output = result.stdout;
    const jsonStart = output.indexOf("{");
    expect(jsonStart).toBeGreaterThanOrEqual(0);
    const graph = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          tasks: Schema.Array(
            Schema.Struct({
              dependencies: StringList,
              resolvedTaskDefinition: Schema.Struct({
                dependsOn: Schema.NullOr(StringList),
                passThroughEnv: Schema.NullOr(StringList),
              }),
              taskId: Schema.String,
            })
          ),
        })
      )
    )(output.slice(jsonStart));
    const rootTurbo = readJsonFile(
      E2ETaskTurboConfig,
      resolve(import.meta.dir, "../../../turbo.json")
    );
    const e2eTask = graph.tasks.find(
      (task) => task.taskId === "deskohub-workspace#test:e2e"
    );

    expect(e2eTask).toBeDefined();
    expect(e2eTask?.dependencies).toEqual(
      expect.arrayContaining([
        "@deskohub/igloohome#generate",
        "deskohub-workspace#i18n:compile",
      ])
    );
    expect(e2eTask?.resolvedTaskDefinition.dependsOn).toEqual(
      expect.arrayContaining(["@deskohub/igloohome#generate", "i18n:compile"])
    );
    expect(
      [...(e2eTask?.resolvedTaskDefinition.passThroughEnv ?? [])].sort()
    ).toEqual([...rootTurbo.tasks["test:e2e"].passThroughEnv].sort());
  });

  test("scopes the Vercel read secret to deployment verification and checkout", () => {
    expect(stepByName("Run checkout E2E").env?.WORKSPACE_E2E_VERCEL_TOKEN).toBe(
      `\${{ secrets.WORKSPACE_E2E_VERCEL_TOKEN }}`
    );

    expect(
      stepByName("Verify the immutable nightly preview").env
        ?.WORKSPACE_E2E_VERCEL_TOKEN
    ).toBe(`\${{ secrets.WORKSPACE_E2E_VERCEL_TOKEN }}`);
    const withoutCheckoutStep = JSON.stringify(
      Object.values(doc.jobs).map((job) => ({
        ...job,
        steps: job.steps?.filter(
          (step) =>
            step.name !== "Run checkout E2E" &&
            step.name !== "Verify the immutable nightly preview"
        ),
      }))
    );
    expect(withoutCheckoutStep).not.toContain("WORKSPACE_E2E_VERCEL_TOKEN");
    expect(serializedWorkflow).toContain("WORKSPACE_E2E_VERCEL_TOKEN");

    expect(serializedWorkflow.includes("WORKSPACE_E2E_RESEND_API_KEY")).toBe(
      false
    );
    expect(serializedWorkflow.includes("secrets.RESEND_API_KEY")).toBe(false);
    expect(
      serializedProductionWorkflow.includes("WORKSPACE_E2E_VERCEL_TOKEN")
    ).toBe(false);
    expect(
      serializedProductionWorkflow.includes("WORKSPACE_E2E_RESEND_API_KEY")
    ).toBe(false);
    expect(serializedProductionWorkflow.includes("EMAIL_API_KEY")).toBe(false);
    expect(serializedProductionWorkflow.includes("BETTER_AUTH")).toBe(false);

    expect(trackedTurboExposures("WORKSPACE_E2E_VERCEL_TOKEN")).toEqual([
      "root tasks.test:e2e.passThroughEnv",
    ]);
    expect(trackedTurboExposures("WORKSPACE_E2E_RESEND_API_KEY")).toEqual([]);
  });

  test("scopes the preview signing secrets to validation and checkout", () => {
    const checkout = stepByName("Run checkout E2E");
    const validation = stepByName("Validate the backend preview signer");
    const stepsGrantingSignerAccess = Object.entries(doc.jobs).flatMap(
      ([job, config]) =>
        (config.steps ?? []).flatMap((step) =>
          /WORKSPACE_(?:E2E|BACKEND_PREVIEW)_BETTER_AUTH_SECRETS/.test(
            JSON.stringify(step)
          )
            ? [[job, step.name]]
            : []
        )
    );
    expect(stepsGrantingSignerAccess).toEqual([
      ["test-e2e", validation.name],
      ["test-e2e", checkout.name],
      ["test-nightly-e2e", validation.name],
      ["test-nightly-e2e", checkout.name],
    ]);
    const approvedKeys = new Map([
      [validation.name, "BETTER_AUTH_SECRETS"],
      [checkout.name, "WORKSPACE_E2E_BETTER_AUTH_SECRETS"],
    ]);
    const jobsWithoutApprovedSignerBindings = Object.fromEntries(
      Object.entries(doc.jobs).map(([job, config]) => [
        job,
        {
          ...config,
          steps: config.steps?.map((step) => {
            if (job !== "test-e2e" && job !== "test-nightly-e2e") return step;
            const approvedKey = approvedKeys.get(step.name);
            if (!approvedKey) return step;
            const env = { ...step.env };
            delete env[approvedKey];
            return { ...step, env };
          }),
        },
      ])
    );
    expect(
      JSON.stringify({ ...doc, jobs: jobsWithoutApprovedSignerBindings })
    ).not.toMatch(/WORKSPACE_(?:E2E|BACKEND_PREVIEW)_BETTER_AUTH_SECRETS/);
    expect(testJob?.steps).toContain(checkout);
    expect(testJob?.steps).toContain(validation);
    expect(testJob).toHaveProperty("environment", "workspace-checkout-e2e");
    expect(serializedProductionWorkflow.includes("BETTER_AUTH")).toBe(false);

    expect(trackedTurboExposures("WORKSPACE_E2E_BETTER_AUTH_SECRETS")).toEqual([
      "root tasks.test:e2e.passThroughEnv",
    ]);
  });

  test("validates the pilot signer with reviewed code before acquiring the preview lease", () => {
    const steps = testJob?.steps ?? [];
    const checkout = stepByName("Checkout workflow actions");
    const validation = stepByName("Validate the backend preview signer");
    expect(checkout.with?.ref).toBe(`\${{ github.workflow_sha }}`);
    expect(checkout.with?.["sparse-checkout"]).toContain(
      "packages/workspace-domain/src/shared/credentials"
    );
    expect(checkout.with?.path).toBe(validation["working-directory"]);
    expect(steps.indexOf(validation)).toBeGreaterThan(steps.indexOf(checkout));
    expect(steps.indexOf(validation)).toBeLessThan(
      steps.indexOf(stepByName("Lease an available date shard"))
    );
    expect(validation["continue-on-error"]).toBeUndefined();
    expect(testJob?.if).toContain(
      "needs.resolve-target.outputs.backend_preview != 'true' || needs.resolve-backend-preview.result == 'success'"
    );
  });

  const sharedTestSigner = "shared-test-signer";
  const validPilotTestSigner = "1:V7m2QqX9arc6tBK51Tz7LWpH3dM8FW2N";
  test.each([
    ["ordinary", "false", validPilotTestSigner, sharedTestSigner, ""],
    ["nightly", "", validPilotTestSigner, sharedTestSigner, ""],
    ["pilot", "true", validPilotTestSigner, validPilotTestSigner, ""],
    [
      "pilot with no signer",
      "true",
      undefined,
      "",
      "BETTER_AUTH_SECRETS is not configured.",
    ],
    [
      "pilot with a weak signer",
      "true",
      "1:weak",
      "1:weak",
      "BETTER_AUTH_SECRETS has a weak secret value.",
    ],
  ])(
    "selects the checkout signer for %s",
    async (_target, pilot, pilotSigner, expected, error) => {
      const pilotKey = "WORKSPACE_BACKEND_PREVIEW_BETTER_AUTH_SECRETS";
      const secrets = new Map([
        ["WORKSPACE_E2E_BETTER_AUTH_SECRETS", sharedTestSigner],
      ]);
      if (pilotSigner !== undefined) secrets.set(pilotKey, pilotSigner);

      const checkout = stepByName("Run checkout E2E");
      const validation = stepByName("Validate the backend preview signer");
      const selector = /^\$\{\{\s*secrets\[(.+)\]\s*\}\}$/.exec(
        String(checkout.env?.WORKSPACE_E2E_BETTER_AUTH_SECRETS)
      )?.[1];
      if (selector === undefined)
        throw new Error("Checkout must look up one selected signing secret");
      const context: WorkflowExpressionContext = {
        contexts: ["needs"],
        values: new Map([
          [
            "needs.resolve-target.outputs.backend_preview",
            workflowExpressionString(pilot),
          ],
        ]),
      };
      const selected = evaluateWorkflowValue(`\${{ ${selector} }}`, context);
      const signer = secrets.get(selected) ?? "";
      expect(signer).toBe(expected);

      const condition = `\${{ ${validation.if} }}`;
      expect(evaluateWorkflowValue(condition, context)).toBe(
        String(pilot === "true")
      );
      if (pilot !== "true") return;

      expect(validation.env?.BETTER_AUTH_SECRETS).toBe(
        `\${{ secrets.${pilotKey} }}`
      );
      const result = await runCommand(
        ["bash", "-e", "-o", "pipefail", "-c", validation.run ?? ""],
        {
          cwd: resolve(import.meta.dir, "../../.."),
          env: { PATH: process.env.PATH, BETTER_AUTH_SECRETS: signer },
        }
      );
      expect(result.exitCode).toBe(error ? 1 : 0);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim()).toBe(
        error ? `Workspace backend preview signer is invalid. ${error}` : ""
      );
    }
  );

  test("the Turborepo secret guard finds global and wildcard exposures", () => {
    const root = readJsonFile(
      TurboConfig,
      resolve(import.meta.dir, "../../../turbo.json")
    );
    const secret = "WORKSPACE_E2E_BETTER_AUTH_SECRETS";
    const injected = (mutate: (turbo: TurboConfig) => TurboConfig) =>
      turboSecretExposures({ root: mutate(structuredClone(root)) }, secret);

    expect(
      injected((turbo) => ({
        ...turbo,
        globalPassThroughEnv: [...(turbo.globalPassThroughEnv ?? []), secret],
      }))
    ).toContain("root globalPassThroughEnv");
    expect(
      injected((turbo) => ({
        ...turbo,
        globalEnv: [...(turbo.globalEnv ?? []), "WORKSPACE_E2E_*"],
      }))
    ).toContain("root globalEnv");
    expect(
      injected((turbo) => ({
        ...turbo,
        tasks: {
          ...turbo.tasks,
          test: { ...turbo.tasks?.test, passThroughEnv: [secret] },
        },
      }))
    ).toContain("root tasks.test.passThroughEnv");
  });

  test("lets Playwright own checkout preparation, scheduling, and parallelism", async () => {
    const playwrightConfig = await playwrightConfigStructure();

    expect(projectByName(playwrightConfig, "checkout-setup")?.teardown).toBe(
      "checkout-cleanup"
    );
    // Preparation is one project, so the case phase waits on one barrier.
    const casePhaseProjects = [
      "account-auth",
      "email-campaign-recipient-preview",
      "access-code-creation",
      ...checkoutCaseProjectNames,
    ];
    for (const name of casePhaseProjects) {
      expect(projectByName(playwrightConfig, name)?.dependencies).toEqual([
        "checkout-setup",
      ]);
    }
    // Queued after every other case-phase project, the access-code case only
    // takes a worker that frees up during the case phase.
    const projectNames = playwrightConfig.projects.map(({ name }) => name);
    for (const name of casePhaseProjects) {
      expect(projectNames.indexOf(name)).toBeLessThanOrEqual(
        projectNames.indexOf("access-code-creation")
      );
    }
  });

  test("leaves the account lane a worker beside the parallel case pool", async () => {
    const playwrightConfig = await playwrightConfigStructure();
    const casePool = projectByName(playwrightConfig, "checkout-cases");

    // Paid cases share the pool; the hosted-payment permit bounds Nexi.
    expect(
      playwrightConfig.projects.filter((project) =>
        project.name?.startsWith("checkout-payment")
      )
    ).toEqual([]);
    expect(casePool?.workers).toBe(playwrightConfig.workers - 1);
    expect(
      projectByName(playwrightConfig, "account-auth")?.dependencies
    ).toEqual(casePool?.dependencies);
  });

  test("runs the Calendar pricing-change case in the case phase without a tail project", async () => {
    const playwrightConfig = await playwrightConfigStructure();

    // The case only mutates the reserved-desk Calendar target, which no other
    // case books, so it no longer needs a project after the case phase.
    expect(
      projectByName(playwrightConfig, "checkout-shared-fixture")
    ).toBeUndefined();
    expect(workspaceE2ENonPaymentCaseIds).toContain(
      "calendar-sale-pricing-changes"
    );
  });

  test("runs read-only navigation beside the checkout graph without gating it", async () => {
    const playwrightConfig = await playwrightConfigStructure();
    const instantNavigationConfig = await loadPlaywrightConfigStructure(
      "./playwright.instant-navigation.config",
      PlaywrightInstantNavigationConfig
    );
    expect(doc.jobs["publish-final-status"].needs).toEqual([
      "resolve-target",
      "fill-bun-package-cache",
      "test-e2e",
      "confirm-backend-preview",
    ]);
    // A target E2E never ran against gets no final status.
    expect(doc.jobs["publish-final-status"].if).toContain(
      "needs.resolve-target.outputs.deployment == 'success'"
    );
    // As a checkout project it extended the setup phase barrier, so no
    // checkout project may run the read-only navigation tests.
    const configDir = resolve(import.meta.dir, "..");
    const instantNavigationDir = resolve(
      configDir,
      instantNavigationConfig.testDir ?? ""
    );
    expect(
      playwrightConfig.projects
        .filter(
          (project) =>
            project.name === "instant-navigation" ||
            (project.testDir !== undefined &&
              resolve(configDir, project.testDir) === instantNavigationDir)
        )
        .map((project) => project.name)
    ).toEqual([]);
    // Concurrent invocations must not clobber each other's artifacts.
    expect(instantNavigationConfig.outputDir).not.toBe(
      playwrightConfig.outputDir
    );
  });

  test("fills the Bun package cache in a job that runs no exact-SHA code", () => {
    const steps = fillJob?.steps ?? [];
    const lookup = stepByName("Look up Bun package cache");
    const fill = stepByName("Fill Bun package cache from install manifests");
    const save = stepByName("Save Bun package cache");
    for (const step of [lookup, fill, save]) {
      expect(steps).toContain(step);
    }
    expect(lookup.uses).toStartWith("actions/cache/restore@");
    expect(lookup.with?.["lookup-only"]).toBe(true);
    expect(lookup.with?.["restore-keys"]).toBeUndefined();
    expect(String(lookup.with?.key)).toStartWith("workspace-e2e-bun-");
    expect(save.uses).toStartWith("actions/cache/save@");
    expect(save.with?.key).toBe(
      `\${{ steps.${lookup.id}.outputs.cache-primary-key }}`
    );
    expect(save.with?.path).toBe(lookup.with?.path);
    const miss = `steps.${lookup.id}.outputs.cache-hit != 'true'`;
    expect(fill.if).toBe(miss);
    expect(save.if).toBe(miss);
    // Bun runs only to fill the cache; workspace-e2e-bun-cache-fill.test.ts
    // executes the fill against a hostile checkout.
    expect(
      steps
        .filter((step) => /\bbunx?\b/.test(step.run ?? ""))
        .map((step) => step.name)
    ).toEqual(["Fill Bun package cache from install manifests"]);
    expect(steps.at(-1)).toBe(save);
    // Its only local action comes from the workflow commit.
    const actionsCheckout = stepByName("Checkout Bun setup action");
    expect(actionsCheckout.with?.ref).toContain("github.workflow_sha");
    const localActions = steps.filter((step) =>
      (step.uses ?? "").startsWith("./")
    );
    expect(localActions.map((step) => step.uses)).toEqual([
      `./${actionsCheckout.with?.path}/.github/actions/setup-bun`,
    ]);
    const fillSetup = stepByName("Set up Bun for the package cache fill");
    const e2eSetup = stepByName("Set up Bun");
    expect(fillSetup.if).toBe(miss);
    expect(fillSetup.with).toEqual(e2eSetup.with);
    expect(fillJob?.permissions).toEqual({ contents: "read" });
  });

  test("keeps the supersession guard alive while the fill and test jobs run", () => {
    const guard = doc.jobs["cancel-superseded-run"];
    expect(guard?.needs).toBe("resolve-target");
    expect(guard?.["timeout-minutes"]).toBeGreaterThan(
      (fillJob?.["timeout-minutes"] ?? Number.POSITIVE_INFINITY) +
        (testJob?.["timeout-minutes"] ?? Number.POSITIVE_INFINITY)
    );
  });

  test("names a failed Bun package cache fill in the allocation status", () => {
    const description = String(
      stepByName("Publish final commit status").env?.ALLOCATION_DESCRIPTION
    );
    const allocationDescription = (
      fill: string,
      shard: string,
      release: string
    ) =>
      evaluateWorkflowValue(description, {
        contexts: ["needs"],
        values: new Map([
          [
            "needs.fill-bun-package-cache.result",
            workflowExpressionString(fill),
          ],
          ["needs.test-e2e.outputs.shard", workflowExpressionString(shard)],
          [
            "needs.test-e2e.outputs.release_outcome",
            workflowExpressionString(release),
          ],
        ]),
      });
    expect(allocationDescription("failure", "", "")).toBe(
      "Workspace E2E Bun package cache fill failed"
    );
    expect(allocationDescription("success", "", "")).toBe(
      "Workspace E2E shard allocation failed"
    );
    expect(allocationDescription("success", "3", "success")).toBe(
      "Workspace E2E shard released"
    );
    expect(allocationDescription("success", "3", "failure")).toBe(
      "Workspace E2E shard release failed"
    );
  });

  test("restores the Bun package cache test-e2e installs from, saving nothing", () => {
    const steps = testJob?.steps ?? [];
    const restore = stepByName("Restore Bun package cache");
    const install = stepByName("Install repository dependencies");
    expect(steps).toContain(restore);
    expect(restore.uses).toStartWith("actions/cache/restore@");
    expect(restore.with?.["restore-keys"]).toBeUndefined();
    expect(restore.with?.["lookup-only"]).toBeUndefined();
    const lookup = stepByName("Look up Bun package cache");
    expect(restore.with?.key).toBe(lookup.with?.key);
    expect(restore.with?.path).toBe(lookup.with?.path);
    // The fill job finishes before test-e2e starts.
    expect(testJob?.needs).toContain("fill-bun-package-cache");
    expect(fillJob?.needs).toBe("resolve-target");
    expect(testJob?.if).toContain(fillJob?.if ?? "");
    expect(testJob?.if).toContain(
      "needs.resolve-backend-preview.result == 'success'"
    );
    expect(steps.indexOf(install)).toBeGreaterThan(steps.indexOf(restore));
    // The fill installs outside the checkout, so this install always starts
    // from an empty tree and runs every lifecycle script.
    expect(install.if).toBeUndefined();
    expect(install.run?.trim()).toBe("bun install --frozen-lockfile");
  });

  test("sets up Bun from the workflow commit before any exact-SHA code runs", () => {
    const steps = testJob?.steps ?? [];
    const setupBun = stepByName("Set up Bun");
    const coordinatorCheckout = stepByName("Checkout workflow actions");
    expect(setupBun.uses).toBe(
      `./${coordinatorCheckout.with?.path}/.github/actions/setup-bun`
    );
    expect(String(coordinatorCheckout.with?.["sparse-checkout"])).toContain(
      ".github/actions/setup-bun"
    );
    // Bun is in place before the package cache steps, the first that run it.
    const setupIndex = steps.indexOf(setupBun);
    expect(setupIndex).toBeGreaterThan(steps.indexOf(coordinatorCheckout));
    expect(setupIndex).toBeLessThan(
      steps.indexOf(stepByName("Restore Bun package cache"))
    );
    expect(
      steps
        .slice(0, setupIndex)
        .filter((step) => /\bbunx?\b/.test(step.run ?? ""))
    ).toEqual([]);
    // The job never calls setup-bun directly, whose cache would save the
    // binary after exact-SHA code ran.
    expect(
      allSteps.filter((step) =>
        (step.uses ?? "").startsWith("oven-sh/setup-bun@")
      )
    ).toEqual([]);
  });

  test("installs Bun only from an archive matching the pinned digest, saving nothing", () => {
    const steps = setupBunAction.runs.steps;
    expect(steps.map((step) => step.name)).toEqual([
      "Restore Bun release",
      "Download Bun release",
      "Install verified Bun release",
      "Set up Bun",
    ]);
    const [restore, download, install, setup] = steps;
    expect(restore?.uses).toStartWith("actions/cache/restore@");
    expect(restore?.with?.["restore-keys"]).toBeUndefined();
    for (const part of ["inputs.bun-version", "runner.os", "runner.arch"]) {
      expect(String(restore?.with?.key)).toContain(part);
    }
    expect(setupBunAction.outputs?.path?.value).toBe(restore?.with?.path);
    expect(download?.if).toBe("steps.restore.outputs.cache-hit != 'true'");
    expect(download?.run).toContain("--retry-all-errors");
    // A restored archive is checked as strictly as a downloaded one.
    expect(install?.if).toBeUndefined();
    expect(install?.env?.BUN_SHA256).toContain("inputs.bun-sha256");
    expect(install?.run).toContain("sha256sum --check --strict");
    // setup-bun then finds the requested version installed and reuses it.
    expect(setup?.uses).toStartWith("oven-sh/setup-bun@");
    expect(setup?.with?.["no-cache"]).toBe(true);
    expect(
      steps.filter((step) => /^actions\/cache(\/save)?@/.test(step.uses ?? ""))
    ).toEqual([]);
  });

  test("saves the Bun release only from main's code, before anything else runs", () => {
    const warmSteps = bunReleaseCacheDoc.jobs.warm?.steps ?? [];
    expect(warmSteps.map((step) => step.uses?.replace(/@.*/, ""))).toEqual([
      "actions/checkout",
      "./.github/actions/setup-bun",
      "actions/cache/save",
    ]);
    const [checkout, setup, save] = warmSteps;
    expect(checkout?.with?.ref).toBeUndefined();
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    expect(save?.if).toContain("github.ref == 'refs/heads/main'");
    expect(save?.if).toContain(
      `steps.${setup?.id}.outputs.cache-hit != 'true'`
    );
    expect(save?.with?.path).toBe(`\${{ steps.${setup?.id}.outputs.path }}`);
    expect(save?.with?.key).toBe(
      `\${{ steps.${setup?.id}.outputs.cache-primary-key }}`
    );
    // The writer saves the release Workspace E2E restores.
    const e2eSetup = stepByName("Set up Bun");
    expect(setup?.with?.["bun-version"]).toBe(e2eSetup.with?.["bun-version"]);
    expect(setup?.with?.["bun-sha256"]).toBe(e2eSetup.with?.["bun-sha256"]);
    expect(String(e2eSetup.with?.["bun-sha256"])).toMatch(/^[0-9a-f]{64}$/);
    expect(bunReleaseCacheDoc.permissions).toEqual({ contents: "read" });
  });

  test("gives only the job that runs no exact-SHA code a cache token that can save", () => {
    // Dispatch triggers default to write access, and exact-SHA code could
    // reach a later action's token, so every job but the fill gets a
    // read-only one and GitHub refuses its saves.
    expect(doc["cache-mode"]).toBe("read");
    expect(
      Object.fromEntries(
        Object.keys(doc.jobs).map((name) => [name, cacheMode(name)])
      )
    ).toEqual({
      "resolve-target": "read",
      "resolve-backend-preview": "read",
      "fill-bun-package-cache": "write",
      "test-e2e": "read",
      "test-nightly-e2e": "read",
      "cancel-superseded-run": "read",
      "confirm-backend-preview": "read",
      "publish-final-status": "read",
      "publish-status-without-run": "read",
    });
    // actions/cache saves in its post-job step, so the workflow uses only
    // the explicit restore and save actions, and saves only in the fill job.
    expect(
      allSteps.filter((step) => /^actions\/cache@/.test(step.uses ?? ""))
    ).toEqual([]);
    expect(
      Object.entries(doc.jobs).flatMap(([name, job]) =>
        (job.steps ?? [])
          .filter((step) => /^actions\/cache\/save@/.test(step.uses ?? ""))
          .map((step) => `${name}: ${step.name}`)
      )
    ).toEqual(["fill-bun-package-cache: Save Bun package cache"]);
    // test-e2e's local actions restore without saving.
    for (const action of [setupBunAction, restorePlaywrightWebKitAction]) {
      expect(
        action.runs.steps.filter((step) =>
          /^actions\/cache(\/save)?@/.test(step.uses ?? "")
        )
      ).toEqual([]);
    }
  });

  test("restores Playwright WebKit from the workflow commit before any exact-SHA code runs", () => {
    const steps = testJob?.steps ?? [];
    const restore = stepByName("Restore Workspace Playwright WebKit");
    const coordinatorCheckout = stepByName("Checkout workflow actions");
    expect(restore.uses).toBe(
      `./${coordinatorCheckout.with?.path}/.github/actions/restore-playwright-webkit`
    );
    expect(String(coordinatorCheckout.with?.["sparse-checkout"])).toContain(
      ".github/actions/restore-playwright-webkit"
    );
    const restoreIndex = steps.indexOf(restore);
    expect(restoreIndex).toBeGreaterThan(steps.indexOf(coordinatorCheckout));
    expect(restoreIndex).toBeLessThan(
      steps.indexOf(stepByName("Install repository dependencies"))
    );
    // When webkit is selected, or when the checked-out commit predates flow
    // selection (no apps/deskohub-workspace/e2e/flows.ts), restore runs first
    // and install installs WebKit's system packages and downloads the browser
    // only on a cache miss.
    const flowSupport = stepByName("Check exact-SHA flow-selection support");
    expect(steps.indexOf(flowSupport)).toBeGreaterThan(
      steps.indexOf(stepByName("Confirm checked-out commit"))
    );
    expect(steps.indexOf(flowSupport)).toBeLessThan(restoreIndex);
    expect(flowSupport.run).not.toMatch(/\bbunx?\b|\bnode\b|\bnpx\b/);
    const install = stepByName("Install Workspace Playwright WebKit");
    expect(steps.indexOf(install)).toBeGreaterThan(restoreIndex);
    const expectedCondition =
      "needs.resolve-target.outputs.install_webkit == 'true' || steps.flow-support.outputs.supported != 'true'";
    expect(restore.if).toBe(expectedCondition);
    expect(install.if).toBe(expectedCondition);
    expect(install.run).toContain("install --with-deps webkit");
  });

  test("restores only the WebKit build of the Workspace's exact Playwright pin", () => {
    const steps = restorePlaywrightWebKitAction.runs.steps;
    expect(steps.map((step) => step.name)).toEqual([
      "Resolve Workspace Playwright version",
      "Restore Playwright WebKit",
    ]);
    const [version, restore] = steps;
    // The pin is read as data, never by running exact-SHA code.
    expect(version?.run).toContain("apps/deskohub-workspace/package.json");
    expect(version?.run).not.toMatch(/\bbunx?\b|\bnode\b|\bnpx\b/);
    expect(restore?.uses).toStartWith("actions/cache/restore@");
    expect(restore?.with?.["restore-keys"]).toBeUndefined();
    // The prefix is new, so no entry an earlier E2E run saved after its
    // exact-SHA code matches it.
    expect(String(restore?.with?.key)).toStartWith(
      "workspace-e2e-playwright-webkit-"
    );
    for (const part of [
      "runner.os",
      "runner.arch",
      `steps.${version?.id}.outputs.image-os`,
      `steps.${version?.id}.outputs.version`,
    ]) {
      expect(String(restore?.with?.key)).toContain(part);
    }
    expect(restorePlaywrightWebKitAction.outputs?.path?.value).toBe(
      restore?.with?.path
    );
    expect(restore?.with?.path).toBe("~/.cache/ms-playwright");
  });

  test("saves Playwright WebKit only from main's code and main's pin", () => {
    const warm = playwrightWebKitCacheDoc.jobs.warm;
    const warmSteps = warm?.steps ?? [];
    expect(warmSteps.map((step) => step.uses?.replace(/@.*/, ""))).toEqual([
      "actions/checkout",
      "./.github/actions/restore-playwright-webkit",
      undefined,
      "actions/cache/save",
    ]);
    const [checkout, restore, download, save] = warmSteps;
    expect(checkout?.with?.ref).toBeUndefined();
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    const miss = `steps.${restore?.id}.outputs.cache-hit != 'true'`;
    expect(download?.if).toBe(miss);
    expect(download?.env?.PLAYWRIGHT_VERSION).toBe(
      `\${{ steps.${restore?.id}.outputs.version }}`
    );
    expect(download?.run).toContain("install webkit");
    expect(save?.if).toContain("github.ref == 'refs/heads/main'");
    expect(save?.if).toContain(miss);
    expect(save?.with?.path).toBe(`\${{ steps.${restore?.id}.outputs.path }}`);
    expect(save?.with?.key).toBe(
      `\${{ steps.${restore?.id}.outputs.cache-primary-key }}`
    );
    // The key holds the runner image, so the writer runs on E2E's runner.
    expect(warm?.["runs-on"]).toBe(testJob?.["runs-on"]);
    expect(playwrightWebKitCacheDoc.permissions).toEqual({
      contents: "read",
    });
  });
});
