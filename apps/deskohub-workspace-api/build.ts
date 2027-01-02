import { argv } from "node:process";
import { bundleBackend } from "@deskohub/workspace-backend/bundle-backend";

const outputs = {
  main: "workspace-api.mjs",
  sandbox: "sandbox.mjs",
  "container-smoke": "container-smoke.mjs",
} as const;

const target = argv[2];
if (target === undefined || !Object.hasOwn(outputs, target)) {
  throw new Error(
    "Select the main, sandbox or container-smoke Workspace API entrypoint."
  );
}

await bundleBackend({
  entrypoint: `./src/${target}.ts`,
  outdir: "./dist",
  name: outputs[target as keyof typeof outputs],
});
