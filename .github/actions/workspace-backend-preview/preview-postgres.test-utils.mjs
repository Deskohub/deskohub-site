// Test-only connections are fixed to the loopback CI database. No
// provider URI, environment defaults or ambient pg settings select it.
import { createRequire } from "node:module";

const portSetting = process.env.WORKSPACE_PREVIEW_TEST_PG_PORT;
export const port = (() => {
  if (portSetting === undefined) return undefined;
  const value = /^[1-9][0-9]{0,4}$/.test(portSetting) ? Number(portSetting) : 0;
  if (value < 1 || value > 65535) throw new Error("WORKSPACE_PREVIEW_TEST_PG_PORT must be a port number from 1 to 65535");
  return value;
})();

export const connection = (name) => ({
  host: "127.0.0.1",
  port,
  user: "workspace",
  password: "workspace",
  database: name,
  ssl: false,
  application_name: "workspace-preview-lease-test",
});

export function pgClient() {
  if (!port) throw new Error("Missing test PostgreSQL port");
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PG")) delete process.env[key];
  }
  return createRequire(new URL("../../../apps/deskohub-workspace/package.json", import.meta.url))("pg").Client;
}
