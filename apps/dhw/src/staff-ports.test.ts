import { expect, test } from "bun:test";
import { dhwRunTimeout, runDhw } from "./testing/dhw-process";

const workspace = "http://127.0.0.1:3018";

test(
  "requires staff authentication before opening pass management",
  async () => {
    const run = await runDhw(
      ["staff", "passes", "admin-passes-list-passes", "--json"],
      { workspace }
    );
    expect(run.exitCode).toBe(1);
    expect(run.stdout + run.stderr).toContain("Run dhw auth");
    expect(run.stdout).not.toContain("/admin/passes");
    expect(run.egress).toEqual([]);
  },
  dhwRunTimeout
);

test(
  "the CLI login handoff gives instructions without approving a request",
  async () => {
    const run = await runDhw(
      ["staff", "cli", "admin-cli-approve-authentication", "--json"],
      { workspace }
    );
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({
      status: "staff_action_required",
      operation: "AdminCli.approveAuthentication",
      url: `${workspace}/admin/cli/authenticate`,
      instruction: expect.stringContaining("dhw auth"),
    });
    expect(run.egress).toEqual([]);
  },
  dhwRunTimeout
);

test(
  "booking lookup and withdrawal settlement stay with the direct commands",
  async () => {
    const run = await runDhw(["staff", "reservations", "--help"], {
      workspace,
    });
    expect(run.exitCode).toBe(0);
    expect(run.stdout).toContain("admin-reservations-export-reservations");
    expect(run.stdout).not.toMatch(/^[ \t]*admin-reservations-get-booking\s/m);
    expect(run.stdout).not.toContain("admin-reservations-settle-withdrawal");
    expect(run.egress).toEqual([]);
  },
  dhwRunTimeout
);
