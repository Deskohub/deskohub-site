import { expect, test } from "bun:test";
import {
  copyFile,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandOutput } from "./shared/command";

test("the local API launcher isolates its environment and can open the invoice font", async () => {
  const root = await mkdtemp(join(tmpdir(), "workspace-local-"));
  const api = join(root, "deskohub-workspace-api");
  const frontend = join(root, "deskohub-workspace");
  try {
    await mkdir(join(api, "dist"), { recursive: true });
    await mkdir(frontend);
    await symlink(
      join(import.meta.dir, "../assets"),
      join(frontend, "assets"),
      "dir"
    );
    await copyFile(
      join(import.meta.dir, "../../deskohub-workspace-api/start-local.sh"),
      join(api, "start-local.sh")
    );
    await writeFile(
      join(api, ".env.development.local"),
      "LOCAL_FIXTURE=yes\nWORKSPACE_SERVICE_ROLE=webhooks\nPORT=9999\n"
    );
    await writeFile(
      join(api, "dist/workspace-api.mjs"),
      `
      import { readFileSync } from "node:fs";
      import assert from "node:assert/strict";
      const env = process.env;
      assert.equal(env.LOCAL_FIXTURE, "yes");
      assert.equal(env.INHERITED_FIXTURE, undefined);
      assert.equal(env.WORKSPACE_SERVICE_ROLE, "api");
      assert.equal(env.WORKSPACE_DEPLOYMENT_STAGE, "development");
      assert.equal(env.WORKSPACE_PUBLIC_ORIGIN, "http://localhost:3000");
      assert.equal(env.NODE_ENV, "development");
      assert.equal(env.VERCEL_ENV, "development");
      assert.equal(env.PORT, "8080");
      assert.ok(readFileSync("assets/fonts/Sculpin/regular.ttf").length > 0);
      console.log("ready");
    `
    );
    const output = await commandOutput(["sh", "start-local.sh"], {
      cwd: api,
      env: {
        PATH: process.env.PATH,
        INHERITED_FIXTURE: "yes",
        WORKSPACE_DEPLOYMENT_STAGE: "production",
      },
    });
    expect(output.trim()).toBe("ready");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
