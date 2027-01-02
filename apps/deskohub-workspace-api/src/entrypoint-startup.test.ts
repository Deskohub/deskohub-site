import { describe, expect, test } from "bun:test";

const value = "synthetic-secret-value";

/**
 * Runs an entrypoint in its own process, as its image does, but without the
 * agent tools' views, which the website's build generates.
 */
const run = async (
  entrypoint: string,
  environment: Readonly<Record<string, string>>
) => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `
        Bun.plugin({
          name: "no-agent-tool-views",
          setup: ({ onLoad }) =>
            onLoad({ filter: /\\/agent-tool-view-documents\\.ts$/ }, () => ({
              contents: \`
                import { AgentToolViewDocuments } from "@deskohub/workspace-backend/features/agent-tools/agent-tool-view";
                import { Layer } from "effect";
                export const BundledAgentToolViewDocuments = Layer.succeed(AgentToolViewDocuments, new Map());
              \`,
              loader: "ts",
            })),
        });
        await import(${JSON.stringify(new URL(entrypoint, import.meta.url).href)});
      `,
    ],
    {
      env: { PATH: process.env.PATH ?? "", PORT: "0", ...environment },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    }
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, output: `${stdout}${stderr}` };
};

describe("an entrypoint on an ordinary stage with a preview setting", () => {
  test.concurrent.each([
    ["./sandbox.ts", "sandbox", "api"],
    ["./sandbox.ts", "sandbox", "tasks-worker"],
    ["./main.ts", "production", "api"],
  ])(
    "%s exits on %s as %s and names only the setting",
    async (entrypoint, stage, role) => {
      const { exitCode, output } = await run(entrypoint, {
        WORKSPACE_DEPLOYMENT_STAGE: stage,
        WORKSPACE_SERVICE_ROLE: role,
        WORKSPACE_PREVIEW_INVENTED_LATER: value,
      });
      expect(output).toContain("WORKSPACE_PREVIEW_INVENTED_LATER");
      expect(output).not.toContain(value);
      expect(exitCode).toBe(1);
    },
    90_000
  );
});
