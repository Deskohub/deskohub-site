import type { BunPlugin } from "bun";

const standaloneBackend: BunPlugin = {
  name: "standalone-workspace-backend",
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
        throw new Error(`The Workspace backend cannot import ${path}.`);
      }
    );
  },
};

/**
 * Bundles backend code into one Node.js module at `outdir/name`. The
 * Workspace API's container and the previews that serve the backend
 * themselves run the same kind of bundle.
 */
export const bundleBackend = ({
  entrypoint,
  outdir,
  name,
}: {
  readonly entrypoint: string;
  readonly outdir: string;
  readonly name: string;
}) =>
  Bun.build({
    entrypoints: [entrypoint],
    outdir,
    naming: { entry: name },
    target: "node",
    format: "esm",
    // sharp loads its platform's native addon at runtime, so each host
    // ships it beside the bundle instead.
    external: ["sharp"],
    plugins: [standaloneBackend],
  });
