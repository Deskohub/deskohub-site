import "@/shared/testing/workspace-test-env";

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildInProcessBackend } from "@/scripts/build-in-process-backend";
import { loadInProcessBackend } from "./in-process-backend-modules.server";

const { NODE_ENV } = process.env;
const appDirectory = process.cwd();
let deployment = "";

// A function of a built deployment runs from the app's directory.
beforeEach(async () => {
  deployment = await mkdtemp(join(tmpdir(), "in-process-backend-"));
  process.chdir(deployment);
  Object.assign(process.env, { NODE_ENV: "production" });
});
afterEach(async () => {
  process.chdir(appDirectory);
  Object.assign(process.env, { NODE_ENV });
  await rm(deployment, { recursive: true });
});

test("a built preview loads the backend its build bundled", async () => {
  await buildInProcessBackend(deployment, { VERCEL_ENV: "preview" });

  expect(await loadInProcessBackend()).toHaveProperty("applicationRpcRoutes");
});

test("a build outside previews and development holds no backend, not even an earlier one", async () => {
  await buildInProcessBackend(deployment, { VERCEL_ENV: "preview" });
  await buildInProcessBackend(deployment, { VERCEL_ENV: "production" });

  await expect(loadInProcessBackend()).rejects.toThrow();
});

test("a preview with a setting of the preview services fails its build", async () => {
  const build = (VERCEL_ENV: string) =>
    buildInProcessBackend(deployment, { VERCEL_ENV }, [
      "VERCEL_ENV",
      "WORKSPACE_PREVIEW_SYNTHETIC",
    ]);

  await expect(build("preview")).rejects.toThrow("WORKSPACE_PREVIEW_SYNTHETIC");
  await expect(loadInProcessBackend()).rejects.toThrow();
  // No production build serves the backend, so the setting breaks nothing.
  await build("production");
});

/** The modules a build compiles for the website's connection to the backend. */
const compiledWithConnection = async (
  nodeEnv: "development" | "production"
) => {
  const { metafile } = await Bun.build({
    entrypoints: [join(import.meta.dir, "workspace-rpc-client.server.ts")],
    target: "node",
    define: { "process.env.NODE_ENV": JSON.stringify(nodeEnv) },
    external: ["next", "sharp"],
    metafile: true,
  });
  return Object.keys(metafile?.inputs ?? {}).join("\n");
};

test("a built website never compiles the backend it serves", async () => {
  const assembly = "workspace-backend/src/application-rpc.ts";

  // `next dev` compiles it, which shows the scan would see it.
  expect(await compiledWithConnection("development")).toContain(assembly);
  const built = await compiledWithConnection("production");
  expect(built).toContain("in-process-workspace-backend.server.ts");
  expect(built).not.toContain(assembly);
});
