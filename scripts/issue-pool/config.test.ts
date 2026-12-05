import { describe, expect, test } from "bun:test";
import { approvalTokens, renderSystemdUnits } from "issue-pool-dispatcher";
import config, { parseAnnotation } from "../../issue-pool.config";

describe("Deskohub issue-pool config", () => {
  const repo = {
    id: 1015951989,
    full_name: "Deskohub/deskohub-site",
    owner: { id: 361691508 },
  };

  test("registers PostHog, Vercel, and Nightly E2E collectors", () => {
    expect(config.intake?.collectors.map((c) => c.name)).toEqual([
      "posthog",
      "vercel",
      "nightly",
    ]);
  });

  test("approval brief includes all required protocol tokens", () => {
    const tokens = approvalTokens(repo.id, 1820, 444);
    const brief = config.approval?.brief({
      repo,
      issue: 1820,
      eventId: 444,
      branch: "issue-pool/approval-1820-444",
      tokens,
      humanName: "Filip",
    });
    expect(brief).toBeDefined();
    expect(brief).toContain(tokens.councilConsensus);
    expect(brief).toContain(tokens.humanApproval);
    expect(brief).toContain(tokens.humanApproved);
    expect(brief).toContain("deskohub-issue-pool.service");
  });

  test("worker brief references the issue and in-T3 human interaction", () => {
    const brief = config.worker.brief({
      repo,
      issue: 1820,
      branch: "issue-pool/issue-1820",
    });
    expect(brief).toContain(
      "https://github.com/Deskohub/deskohub-site/issues/1820"
    );
    expect(brief).toContain("Fixes #1820");
    expect(brief).toContain("T3 Code session");
  });

  test("renders systemd units for deskohub-issue-pool", () => {
    const units = renderSystemdUnits(config, {
      projectRoot: "/home/dev/Projects/deskohub",
    });
    expect(units.serviceFileName).toBe("deskohub-issue-pool.service");
    expect(units.timerFileName).toBe("deskohub-issue-pool.timer");
    expect(units.serviceContent).toContain(
      "StateDirectory=deskohub-issue-pool"
    );
    expect(units.serviceContent).toContain("%h/.npm-global/bin");
  });
});

describe("Nightly E2E annotations", () => {
  test("accepts a known workspace diagnostic code", () => {
    const parsed = parseAnnotation({
      message:
        "case=hosted-payment,step=webhook,diagnostic_code=nexi_webhook_parse_failed,outcome=failed,failure_kind=error",
    });
    expect(parsed?.title).toBe("Nightly E2E: hosted-payment / webhook");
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
});
