import { argv } from "node:process";

const target = argv[2];
if (target !== "main" && target !== "sandbox") {
  throw new Error("Select the main or sandbox Workspace API entrypoint.");
}

await Bun.build({
  entrypoints: [`./src/${target}.ts`],
  outdir: "./dist",
  naming: { entry: target === "main" ? "workspace-api.mjs" : "sandbox.mjs" },
  target: "node",
  format: "esm",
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
