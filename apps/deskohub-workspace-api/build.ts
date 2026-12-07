import { argv } from "node:process";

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

await Bun.build({
  entrypoints: [`./src/${target}.ts`],
  outdir: "./dist",
  naming: { entry: outputs[target as keyof typeof outputs] },
  target: "node",
  format: "esm",
  // sharp loads its platform's native addon at runtime, so the image
  // installs it beside the bundle instead.
  external: ["sharp"],
  plugins: [
    {
      name: "standalone-workspace-api",
      setup(build) {
        // pdfkit loads its standard fonts with a runtime `createRequire`
        // of its own `#standard-fonts/*` imports, which a single-file bundle
        // cannot resolve; bundle the fonts as static requires instead.
        build.onLoad(
          { filter: /\/pdfkit\/js\/pdfkit\.node\.mjs$/ },
          async ({ path }) => ({
            contents: (await Bun.file(path).text()).replaceAll(
              /require\$1\('#standard-fonts\/(\w+)'\)/g,
              "require('./standard-fonts/$1.cjs')"
            ),
            loader: "js",
          })
        );
        build.onResolve(
          { filter: /^(next|server-only|botid\/server|react\/cache)(\/|$)/ },
          ({ path }) => {
            throw new Error(`The Workspace API cannot import ${path}.`);
          }
        );
      },
    },
  ],
});
