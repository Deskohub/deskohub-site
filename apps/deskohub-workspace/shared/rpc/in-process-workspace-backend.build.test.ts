import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Schema } from "effect";
import { inProcessBackendBundle } from "./in-process-backend-build.js";

// Checks the server functions of a build that names no preview or development
// stage, as production's doesn't, so it stays out of the default suite. Build,
// then select it by path:
//   bun turbo run build:compile --filter=deskohub-workspace
//   bun --cwd apps/deskohub-workspace run test:build-output

const serverDirectory = path.resolve(import.meta.dir, "../../.next/server");

const decodeSourceMap = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      sources: Schema.optional(Schema.Array(Schema.NullOr(Schema.String))),
      sections: Schema.optional(
        Schema.Array(
          Schema.Struct({
            map: Schema.Struct({
              sources: Schema.Array(Schema.NullOr(Schema.String)),
            }),
          })
        )
      ),
    })
  )
);

const decodeTrace = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ files: Schema.Array(Schema.String) }))
);

/** Every module the server functions hold, by its path in the repository. */
const readServerModules = async () => {
  const modules = new Set<string>();
  for await (const file of new Bun.Glob("**/*.js.map").scan(serverDirectory)) {
    const { sources = [], sections = [] } = decodeSourceMap(
      await readFile(path.join(serverDirectory, file), "utf8")
    );
    for (const source of [
      ...sources,
      ...sections.flatMap(({ map }) => map.sources),
    ]) {
      const [module] = source?.match(/(?:apps|packages)\/.*$/) ?? [];
      if (module) modules.add(module);
    }
  }
  return modules;
};

test("a production build holds no Workspace backend to serve itself", {
  timeout: 120_000,
}, async () => {
  const modules = await readServerModules();

  // Proves the scan sees the module that replaces the backend.
  expect(modules).toContain(
    "apps/deskohub-workspace/shared/rpc/excluded-workspace-backend.server.ts"
  );
  expect(modules).not.toContain(
    "apps/deskohub-workspace/shared/rpc/in-process-workspace-backend.server.ts"
  );
  expect(modules).not.toContain(
    "packages/workspace-backend/src/application-rpc.ts"
  );
});

test("a production build ships no bundled Workspace backend", async () => {
  const shipped = new Set<string>();
  for await (const trace of new Bun.Glob("**/*.nft.json").scan(
    serverDirectory
  )) {
    const { files } = decodeTrace(
      await readFile(path.join(serverDirectory, trace), "utf8")
    );
    for (const file of files) shipped.add(path.basename(file));
  }

  // Proves the scan sees what the functions ship.
  expect(shipped).toContain("package.json");
  expect(shipped).not.toContain(path.basename(inProcessBackendBundle));
  expect(await Bun.file(inProcessBackendBundle).exists()).toBe(false);
});
