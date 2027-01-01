import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Schema } from "effect";
import { readJsonFile } from "@/shared/testing/json-file.test-utils";
import {
  findStepByName,
  parseWorkflow,
  type WorkflowStep,
  workflowStepNames,
} from "./shared/workflow-contract";

const workflowPath = resolve(
  import.meta.dir,
  "../../../.github/workflows/deploy-workspace-production.yml"
);

const doc = parseWorkflow(workflowPath);
const cutover = doc.jobs.cutover;
const stepNames = workflowStepNames(doc);
const allSteps = Object.values(doc.jobs).flatMap((job) => job.steps ?? []);
const rawWorkflow = readFileSync(workflowPath, "utf8");
const stepByName = (name: string): WorkflowStep => {
  const step = findStepByName(doc, name);
  if (step === undefined) throw new Error(`workflow has no step "${name}"`);
  return step;
};

const stepIndexOfName = (name: string): number => stepNames.indexOf(name);

describe("deploy-workspace-production workflow", () => {
  test("stages both deployments and migrates before either provider can cut over", () => {
    expect(doc.jobs["vercel-baseline"].if).toContain("github.ref_protected");
    expect(doc.jobs["gcp-baseline"].needs).toBe("vercel-baseline");
    expect(doc.jobs["vercel-build"].needs).toEqual([
      "vercel-baseline",
      "gcp-baseline",
    ]);
    expect(doc.jobs["gcp-stage"].needs).toEqual([
      "vercel-baseline",
      "vercel-build",
    ]);
    expect(doc.jobs["migrate-and-verify"].needs).toEqual([
      "vercel-baseline",
      "vercel-build",
      "gcp-stage",
    ]);
    expect(doc.jobs["migrate-and-verify"].if).toContain(
      "needs.gcp-stage.result == 'success'"
    );
    expect(doc.jobs["migrate-and-verify"].if).toContain(
      "needs.gcp-stage.result == 'skipped' && needs.vercel-baseline.outputs.backend-deploy == 'false'"
    );
    expect(cutover.needs).toEqual(["vercel-baseline", "migrate-and-verify"]);
    expect(cutover.if).toContain(
      "needs.migrate-and-verify.result == 'success'"
    );
    expect(cutover.permissions).toEqual({
      contents: "read",
      "id-token": "write",
    });
    expect(stepByName("Stage the immutable Cloud Run release").run).toContain(
      'release stage --sha "$GITHUB_SHA" --image-digest "$IMAGE_DIGEST"'
    );
    expect(stepByName("Verify zero-traffic candidate health").run).toContain(
      '[[ "$anonymous_status" == 403 ]]'
    );
    expect(stepByName("Stage the immutable Cloud Run release").run).toContain(
      'has("active") and .active == null'
    );
    expect(stepByName("Verify zero-traffic candidate health").if).toBe(
      "steps.stage.outputs.candidate_url != ''"
    );
    // The foundation pins the serving and rollback images before the new
    // image is pushed, so the push can never age either out of retention.
    expect(stepByName("Apply the foundation").run).toContain(
      "release.run.ts foundation"
    );
    expect(
      stepByName("Apply the foundation")["timeout-minutes"]
    ).toBeGreaterThanOrEqual(15);
    expect(
      Number(doc.jobs["gcp-stage"]["timeout-minutes"])
    ).toBeGreaterThanOrEqual(60);
    expect(stepIndexOfName("Apply the foundation")).toBeLessThan(
      stepIndexOfName("Build and push the checked-out commit")
    );
    expect(
      stepIndexOfName("Verify zero-traffic candidate health")
    ).toBeLessThan(stepIndexOfName("Migrate production database"));
    expect(stepIndexOfName("Migrate production database")).toBeLessThan(
      stepIndexOfName("Promote the staged Cloud Run release")
    );
  });

  test("checks the backend settings before anything is built, migrated or deployed", () => {
    const name =
      "Verify the deploy job supplies every setting the backend needs";
    const check = stepByName(name);
    expect(
      doc.jobs["gcp-baseline"].steps?.some((step) => step.name === name)
    ).toBe(true);
    expect(check.if).toBeUndefined();
    expect(check["continue-on-error"]).toBeUndefined();
    expect(check.run).toContain("bun scripts/production-stack-config.ts");
    // Only a deliberately skipped baseline lets the build go on without it.
    expect(doc.jobs["vercel-build"].if).toContain(
      "needs.gcp-baseline.result == 'success'"
    );
    for (const later of [
      "Capture the live Cloud Run rollback baseline",
      "Build staged production deployment",
      "Apply the foundation",
      "Migrate production database",
    ]) {
      expect(stepIndexOfName(name)).toBeLessThan(stepIndexOfName(later));
    }
  });

  test("builds the backend image with the feature flags the website build read", () => {
    const build = stepByName("Build staged production deployment");
    expect(doc.jobs["vercel-build"].outputs?.["feature-flag-snapshot"]).toBe(
      `\${{ steps.${build.id}.outputs.feature-flag-snapshot }}`
    );

    const name = "Take over the feature flags the website build read";
    const takeOver = stepByName(name);
    const image = stepByName("Build and push the checked-out commit");
    expect(doc.jobs["gcp-stage"].steps).toContain(takeOver);
    expect(takeOver.env).toEqual({
      RELEASE_FEATURE_FLAG_SNAPSHOT:
        "$" + "{{ needs.vercel-build.outputs.feature-flag-snapshot }}",
    });
    expect(takeOver.run).toBe(
      "bun scripts/sync-posthog-feature-flags.ts --release"
    );
    expect(stepIndexOfName(name)).toBeLessThan(
      stepIndexOfName(image.name ?? "")
    );

    // The image comes from the commit, so the file has to follow it there.
    const script = image.run ?? "";
    const snapshotFile =
      "packages/workspace-domain/src/features/feature-flags/generated/flag-snapshot.ts";
    expect(existsSync(resolve(import.meta.dir, "../../..", snapshotFile))).toBe(
      true
    );
    expect(script).toContain(`snapshot=${snapshotFile}`);
    const copy = script.indexOf('cp "$snapshot" "$context/$snapshot"');
    expect(copy).toBeGreaterThan(script.indexOf("git archive"));
    expect(copy).toBeLessThan(script.indexOf("docker buildx build"));

    // The website build already holds the key; GitHub needs no copy of it.
    expect(rawWorkflow).not.toContain("secrets.POSTHOG");
  });

  test("typechecks the Workspace on the runner because the Vercel build only builds", () => {
    const workspaceTurbo = readJsonFile(
      Schema.Struct({
        tasks: Schema.Record(
          Schema.String,
          Schema.Struct({
            dependsOn: Schema.optionalKey(Schema.Array(Schema.String)),
          })
        ),
      }),
      resolve(import.meta.dir, "../turbo.json")
    );
    const typecheckStep = stepByName("Typecheck Workspace");

    expect(workspaceTurbo.tasks["build:compile"]?.dependsOn).not.toContain(
      "typecheck"
    );
    expect(typecheckStep.run).toBe(
      "bun turbo typecheck --filter=deskohub-workspace"
    );
    expect(stepIndexOfName("Typecheck Workspace")).toBeLessThan(
      stepIndexOfName("Build staged production deployment")
    );
  });

  test("probes staged auth readiness between migration and promotion", () => {
    const migrationIndex = stepIndexOfName("Migrate production database");
    const probeIndex = stepIndexOfName(
      "Probe staged deployment auth readiness"
    );
    const promoteIndex = stepIndexOfName(
      "Promote the staged Vercel deployment"
    );

    expect(probeIndex).toBeGreaterThan(migrationIndex);
    expect(probeIndex).toBeLessThan(promoteIndex);
  });

  test("blocks promotion when the staged RPC probe fails", () => {
    const probe = stepByName("Probe staged deployment auth readiness");
    const promote = stepByName("Promote the staged Vercel deployment");
    expect(probe.env?.WORKSPACE_EMAIL_PREFERENCES_TRANSPORT).toBe(
      `\${{ needs.vercel-baseline.outputs.email-transport }}`
    );
    expect(probe["continue-on-error"]).toBeUndefined();
    expect(promote.if).toBe("success() && !cancelled()");
    expect(stepIndexOfName(probe.name ?? "")).toBeLessThan(
      stepIndexOfName(promote.name ?? "")
    );
  });

  test("exposes the protection secret only to the staged probe", () => {
    // The job-level env must not carry the bypass secret; only the staged
    // probe step receives it.
    expect(Object.keys(cutover.env ?? {})).not.toContain(
      "VERCEL_AUTOMATION_BYPASS_SECRET"
    );
    const secretOutsideProbe = allSteps
      .filter((step) => step.name !== "Probe staged deployment auth readiness")
      .some((step) =>
        JSON.stringify(step.env ?? {}).includes("VERCEL_AUTOMATION_BYPASS")
      );
    expect(secretOutsideProbe).toBe(false);
  });

  test("runs both recovery steps inside the cutover job when the release was attempted and verification did not finish", () => {
    expect(cutover.if).toContain("always()");
    const promotion = stepByName("Promote the staged Cloud Run release");
    const promoteScript = promotion.run ?? "";
    expect(
      promoteScript.indexOf("release verify-cutover-evidence")
    ).toBeGreaterThan(-1);
    expect(
      promoteScript.indexOf("release verify-cutover-evidence")
    ).toBeLessThan(promoteScript.indexOf("possibly_started=true"));
    expect(promoteScript.indexOf("possibly_started=true")).toBeGreaterThan(-1);
    expect(promoteScript.indexOf("possibly_started=true")).toBeLessThan(
      promoteScript.indexOf("release.run.ts promote")
    );

    const vercelRestore = stepByName(
      "Restore and verify the recorded Vercel baseline"
    );
    const gcpRestore = stepByName(
      "Restore and verify the recorded Cloud Run baseline"
    );
    for (const restore of [vercelRestore, gcpRestore]) {
      expect(cutover.steps).toContain(restore);
      expect(restore.if).toContain("always()");
      expect(restore.if).toContain("steps.verified.outcome != 'success'");
      expect(restore["continue-on-error"]).toBeUndefined();
      expect(restore["timeout-minutes"]).toBeGreaterThan(0);
    }
    const restoresUnverified =
      "always() && steps.verified.outcome != 'success'";
    expect(vercelRestore.if?.replaceAll(/\s+/g, " ")).toBe(
      [
        restoresUnverified,
        "&& (steps.promote-vercel.outputs.promotion_state == 'possibly-started'",
        "|| steps.promote-vercel.outputs.promotion_state == 'recovery-needed'",
        "|| steps.promote-vercel.outputs.promoted == 'true')",
      ].join(" ")
    );
    expect(vercelRestore.run).toContain("workspace-vercel-baseline.json");
    const gcpRecoveryCondition = [
      "always() && steps.promote-gcp.outputs.possibly_started == 'true'",
      "&& (steps.verified.outcome != 'success'",
      "|| steps.confirm-gcp.outputs.no_longer_serves == 'true')",
    ].join(" ");
    expect(gcpRestore.if?.replaceAll(/\s+/g, " ")).toBe(gcpRecoveryCondition);
    expect(
      stepByName("Refresh production Google Cloud credentials for recovery").if
    ).toBe(gcpRestore.if);
    expect(gcpRestore.run).toContain("workspace-gcp-baseline.json");
    expect(gcpRestore.run).toContain("workspace-gcp-staged.json");

    const recoveryError = stepByName(
      "Report an unverified production rollback"
    );
    expect(recoveryError.if).toContain("steps.restore-vercel.outcome");
    expect(recoveryError.if).toContain("steps.restore-gcp.outcome");
    expect(recoveryError.run).toContain("recovery-needed");
  });

  test("lets a cancelled release step record how it ended", () => {
    // GitHub signals only the step's own process, so the release has to be
    // that process: any command after it would need the shell to stay.
    for (const [name, command] of [
      ["Apply the foundation", "foundation"],
      ["Promote the staged Cloud Run release", "promote"],
      ["Restore and verify the recorded Cloud Run baseline", "restore"],
    ] as const) {
      const [before, after] = (stepByName(name).run ?? "").split(
        `exec bun release.run.ts ${command}`
      );
      expect(before, name).toBeTruthy();
      expect(after?.replaceAll("\\\n", "").trim(), name).not.toContain("\n");
    }
  });

  test("promotes Cloud Run, verifies both providers, and commits before IndexNow", () => {
    const ordered = [
      "Verify the Vercel inputs before any promotion",
      "Promote the staged Cloud Run release",
      "Verify promoted Cloud Run health before Vercel cutover",
      "Verify public webhooks service health",
      "Promote the staged Vercel deployment",
      "Verify canonical Vercel smoke",
      "Verify canonical Cloud Run health",
      "Commit the verified production cutover",
      "Record that the release passed its checks",
      "Restore and verify the recorded Vercel baseline",
      "Restore and verify the recorded Cloud Run baseline",
      "Submit published pages to IndexNow",
    ];
    const positions = ordered.map(stepIndexOfName);
    expect(positions.every((index) => index >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    // Providers reach the webhooks service without Google credentials.
    expect(
      stepByName("Verify public webhooks service health").env
    ).toBeUndefined();
    const commit = stepByName("Commit the verified production cutover");
    expect(commit.if).toContain("steps.smoke-vercel.outcome == 'success'");
    expect(commit.if).toContain("steps.smoke-gcp.outcome == 'success'");
    const indexNow = stepByName("Submit published pages to IndexNow");
    expect(indexNow.if).toBe(
      "success() && steps.verified.outcome == 'success'"
    );
    expect(indexNow["continue-on-error"]).toBe(true);
    expect(indexNow["timeout-minutes"]).toBeGreaterThan(0);
  });

  test("records a good release only after every check of the cutover", () => {
    const confirms = (step: WorkflowStep) =>
      step.run?.includes("release.run.ts confirm") === true;
    const steps = cutover.steps ?? [];
    expect(allSteps.filter(confirms)).toHaveLength(1);
    const confirm = steps.find(confirms);
    // Without a status function, a step runs only while all before it passed.
    expect(confirm?.if).toBe(
      "needs.vercel-baseline.outputs.backend-deploy == 'true'"
    );
    const checks = steps.flatMap((step, index) =>
      step.name?.startsWith("Verify") ? [index] : []
    );
    expect(checks.length).toBeGreaterThan(4);
    expect(steps.findIndex(confirms)).toBeGreaterThan(Math.max(...checks));
    for (const index of checks) {
      expect(steps[index]?.["continue-on-error"]).toBeUndefined();
    }
  });

  describe("a release that passed every check", () => {
    const confirm = stepByName("Record that the release passed its checks");
    const report = stepByName(
      "Report a live release whose checks are not recorded"
    );
    const restoreGcp = stepByName(
      "Restore and verify the recorded Cloud Run baseline"
    );
    const restoreVercel = stepByName(
      "Restore and verify the recorded Vercel baseline"
    );
    const followVercel = stepByName(
      "Return Vercel to the baseline Cloud Run serves"
    );
    /** Which steps run, with GitHub's own operators read as JavaScript. */
    const runs = (step: WorkflowStep, facts: Record<string, string>) => {
      const expression = (step.if ?? "")
        .replaceAll("always()", "true")
        .replaceAll(
          /(?:steps|needs)\.[\w.-]+/g,
          (path) => `"${facts[path] ?? ""}"`
        );
      expect(expression).toMatch(/^(?:[\s()!=&|]|true|"[^"]*"|'[^']*')*$/);
      return Boolean(new Function(`return (${expression});`)());
    };
    const live = {
      "needs.vercel-baseline.outputs.backend-deploy": "true",
      "steps.promote-gcp.outputs.possibly_started": "true",
      "steps.promote-vercel.outputs.promoted": "true",
      "steps.verified.outcome": "success",
    };
    const endings = (facts: Record<string, string>) =>
      [restoreVercel, restoreGcp, followVercel, report]
        .filter((step) => runs(step, facts))
        .map(({ name }) => name);

    test("stays live and is reported when that cannot be recorded", () => {
      // An outage, the step's own time limit, or no credentials at all.
      for (const outcome of ["failure", "cancelled", "skipped"]) {
        expect(
          endings({ ...live, "steps.confirm-gcp.outcome": outcome })
        ).toEqual([report.name]);
      }
      expect(report.run).toContain("release confirm --release-id");
      expect(report.run?.trim()).toEndWith("exit 1");
      expect(confirm["continue-on-error"]).toBeUndefined();
    });

    test("ends quietly once that is recorded", () => {
      expect(
        endings({ ...live, "steps.confirm-gcp.outcome": "success" })
      ).toEqual([]);
    });

    test("returns Vercel only after Cloud Run when it no longer serves", () => {
      const gone = {
        ...live,
        "steps.confirm-gcp.outcome": "failure",
        "steps.confirm-gcp.outputs.no_longer_serves": "true",
      };
      expect(endings(gone)).toEqual([restoreGcp.name]);
      expect(
        endings({ ...gone, "steps.restore-gcp.outcome": "failure" })
      ).toEqual([restoreGcp.name]);
      expect(
        endings({ ...gone, "steps.restore-gcp.outcome": "success" })
      ).toEqual([restoreGcp.name, followVercel.name]);
      const steps = cutover.steps ?? [];
      expect(steps.indexOf(followVercel)).toBeGreaterThan(
        steps.indexOf(restoreGcp)
      );
      expect(followVercel.run).toBe(restoreVercel.run);
      expect(confirm.run).toContain('"$status" == 3');
    });

    test("still rolls back both providers when a check failed", () => {
      expect(
        endings({
          ...live,
          "steps.verified.outcome": "skipped",
          "steps.confirm-gcp.outcome": "skipped",
        })
      ).toEqual([restoreVercel.name, restoreGcp.name]);
    });

    test("lets no later job run until that is recorded", () => {
      // Any failed step fails the job, and nothing here hides the failure.
      for (const [name, job] of Object.entries(doc.jobs)) {
        if ([job.needs].flat().includes("cutover")) {
          expect(job.if, name).toContain("needs.cutover.result == 'success'");
        }
      }
    });
  });

  test("reserves time for both cutover finalizers", () => {
    for (const step of cutover.steps ?? []) {
      if (step.uses || step.run?.match(/\b(bun|curl)\b/)) {
        expect(step["timeout-minutes"], step.name ?? step.uses).toBeGreaterThan(
          0
        );
      }
    }
    expect(
      stepByName("Restore and verify the recorded Vercel baseline")[
        "timeout-minutes"
      ]
    ).toBeGreaterThan(20);
    const boundedStepMinutes = (cutover.steps ?? []).reduce(
      (total, step) => total + (step["timeout-minutes"] ?? 0),
      0
    );
    expect(Number(cutover["timeout-minutes"])).toBeGreaterThan(
      boundedStepMinutes
    );
  });

  test("keeps GitHub free of Better Auth, Resend, and mail authority", () => {
    expect(rawWorkflow.includes("WORKSPACE_E2E_RESEND_API_KEY")).toBe(false);
    expect(rawWorkflow.includes("EMAIL_API_KEY")).toBe(false);
    expect(rawWorkflow.includes("BETTER_AUTH")).toBe(false);
  });

  test("moves campaign texts only after a committed cutover, and can't undo or hide it", () => {
    const move = doc.jobs["move-campaign-texts"];
    expect(move.needs).toBe("cutover");
    // A skipped Cloud Run job must not skip the move silently.
    expect(move.if).toBe(
      "$" + "{{ !cancelled() && needs.cutover.result == 'success' }}"
    );
    const step = stepByName("Move campaign texts to the Email Library");
    expect(move.steps).toContainEqual(step);
    expect(step["continue-on-error"]).toBeUndefined();
    expect(step["timeout-minutes"]).toBeGreaterThan(0);
    for (const job of Object.values(doc.jobs))
      expect([job.needs].flat()).not.toContain("move-campaign-texts");
  });

  test("Workspace CI runs the campaign text move from a clean install, as the release does", () => {
    const install = "bun install --frozen-lockfile";
    const afterInstall = (steps: readonly WorkflowStep[] = []) =>
      steps.slice(steps.findIndex(({ run }) => run === install) + 1);
    const [generate, move] = afterInstall(
      doc.jobs["move-campaign-texts"].steps
    );
    expect(move).toBe(stepByName("Move campaign texts to the Email Library"));

    const ci = parseWorkflow(
      resolve(import.meta.dir, "../../../.github/workflows/workspace-tests.yml")
    );
    // Any step between them could generate what the release job lacks.
    const [ciGenerate, ciMove] = afterInstall(
      ci.jobs["validate-workspace"]?.steps
    );
    expect(ciGenerate?.run).toBeDefined();
    expect(ciGenerate?.run).toBe(generate?.run);
    expect(ciMove?.["working-directory"]).toBe(move?.["working-directory"]);
    const script = "bun scripts/move-campaign-texts.ts";
    for (const step of [move, ciMove]) {
      expect(step?.run?.trim()).toEndWith(script);
      expect(step?.["continue-on-error"]).toBeUndefined();
    }
  });

  test("exposes the Neon API key only to the steps that write the production database", () => {
    // Dependency install and the Next build run third-party code, so the
    // database-admin credential stays scoped to the steps that use it.
    const databaseSteps = [
      "Migrate production database",
      "Move campaign texts to the Email Library",
    ];
    for (const job of Object.values(doc.jobs)) {
      expect(Object.keys(job.env ?? {})).not.toContain("NEON_API_KEY");
    }
    const keyOutsideDatabaseSteps = allSteps
      .filter((step) => !databaseSteps.includes(step.name ?? ""))
      .some((step) => JSON.stringify(step.env ?? {}).includes("NEON_API_KEY"));
    expect(keyOutsideDatabaseSteps).toBe(false);
  });

  test("never sends a production magic link as a release probe", () => {
    expect(rawWorkflow.includes("sign-in/magic-link")).toBe(false);
  });
});
