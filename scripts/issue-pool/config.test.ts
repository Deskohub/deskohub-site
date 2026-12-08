import { describe, expect, test } from "bun:test";
import {
  poolWorkflowNames,
  renderWorkflowFile,
  validatePoolConfig,
} from "issue-pool-dispatcher";
import config, { parseAnnotation } from "../../issue-pool.config";

const repo = {
  id: 1015951989,
  full_name: "Deskohub/deskohub-site",
  owner: { id: 361691508, type: "Organization" },
};
const issue = 1820;
const url = "https://github.com/Deskohub/deskohub-site/issues/1820";
const removedProtocolText = [
  "nudgeDispatcher",
  "systemd-run",
  "deskohub-issue-pool.service",
  "awaiting-approval",
  "exact standalone line",
];

describe("Deskohub issue-pool config", () => {
  test("is a valid pool config", () => {
    expect(() => validatePoolConfig(config)).not.toThrow();
  });

  test("registers the deskohub-issue-pool workflows every 30 minutes", () => {
    expect(config.workflow).toEqual({
      name: "deskohub-issue-pool",
      schedule: "30 minutes",
    });
    expect(poolWorkflowNames(config.workflow.name)).toEqual({
      intake: "deskohub-issue-pool-intake",
      approval: "deskohub-issue-pool-approval",
      worker: "deskohub-issue-pool-worker",
    });
  });

  test("loads the pool environment without systemd", () => {
    expect(config.envFile).toBe("/home/dev/.config/issue-pool/issue-pool.env");
    expect(config.extraPath).toEqual(["%h/.npm-global/bin"]);
    expect(config).not.toHaveProperty("systemd");
    expect(config.approval).not.toHaveProperty("parkedLabel");
    expect(config.approval).not.toHaveProperty("trustedHumanActorIds");
  });

  test("registers PostHog, Vercel, and Nightly E2E collectors", () => {
    expect(config.intake?.collectors.map((c) => c.name)).toEqual([
      "posthog",
      "vercel",
      "nightly",
    ]);
  });

  test("approval brief asks for a typed verdict through Council", () => {
    const brief = config.approval?.brief({
      repo,
      issue,
      title: "Choose a refund policy",
      url,
      humanName: "Filip",
    });
    expect(brief).toContain(url);
    expect(brief).toContain("agent-decision");
    expect(brief).toContain("human-required");
    expect(brief).toContain("role-council");
    expect(brief).toContain("council-consensus");
    expect(brief).toContain("councilInput");
    for (const text of removedProtocolText) {
      expect(brief).not.toContain(text);
    }
    expect(brief).not.toMatch(/issue-pool-(council|human)/);
  });

  test("worker brief references the issue and in-T3 human interaction", () => {
    const brief = config.worker.brief({
      repo,
      issue,
      title: "Fix the checkout",
      url,
      branch: "issue-pool/issue-1820",
    });
    expect(brief).toContain(url);
    expect(brief).toContain("Fixes #1820");
    expect(brief).toContain("T3 Code session");
    expect(brief).toContain("submit the structured result");
    for (const text of removedProtocolText) {
      expect(brief).not.toContain(text);
    }
  });

  test("renders a workflow file that registers the pool", () => {
    const file = renderWorkflowFile({
      configPath: "/home/dev/Projects/deskohub/issue-pool.config.ts",
      projectRoot: "/home/dev/Projects/deskohub",
      dispatcherEntry:
        "/home/dev/Projects/deskohub/node_modules/issue-pool-dispatcher/dist/index.js",
    });
    expect(file).toContain(
      'import config from "file:///home/dev/Projects/deskohub/issue-pool.config.ts";'
    );
    expect(file).toContain(
      'import { registerPoolWorkflows } from "file:///home/dev/Projects/deskohub/node_modules/issue-pool-dispatcher/dist/index.js";'
    );
    expect(file).toContain('projectRoot: "/home/dev/Projects/deskohub"');
    expect(file).toContain(
      "registerPoolWorkflows({ T3, Effect, Schema, Option, Duration, Schedule }, config"
    );
    expect(file).not.toMatch(/from ["'](effect|bun:)/);
  });
});

describe("Nightly E2E annotations", () => {
  test("accepts a known workspace diagnostic code", () => {
    const parsed = parseAnnotation({
      message:
        "case=hosted-payment,step=webhook,diagnostic_code=nexi_webhook_parse_failed,outcome=failed,failure_kind=error",
    });
    expect(parsed?.title).toBe("Nightly E2E: hosted-payment / webhook");
    expect(parsed?.key).toMatch(/^nightly:case:[0-9a-f]{64}$/);
    expect(parsed?.evidence).toContain("nexi_webhook_parse_failed");
  });

  test("rejects an unknown diagnostic code", () => {
    expect(
      parseAnnotation({
        message:
          "case=hosted-payment,step=webhook,diagnostic_code=unknown_code,outcome=failed,failure_kind=error",
      })
    ).toBeNull();
  });

  test("accepts a step timeout without a diagnostic code", () => {
    const parsed = parseAnnotation({
      message:
        "case=hosted-payment,step=webhook,outcome=timed_out,failure_kind=timeout",
    });
    expect(parsed?.title).toBe("Nightly E2E: hosted-payment / webhook");
    expect(parsed?.evidence).toContain("- Failure kind: `timeout`");
  });

  test("rejects a failure without a diagnostic code", () => {
    expect(
      parseAnnotation({
        message:
          "case=hosted-payment,step=webhook,outcome=failed,failure_kind=error",
      })
    ).toBeNull();
  });
});
