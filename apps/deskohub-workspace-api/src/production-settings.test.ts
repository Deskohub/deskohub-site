import { expect, test } from "bun:test";
import { productionBackendSettings } from "@deskohub/workspace-infrastructure/src/config/production-backend-settings";
import {
  productionSourceFiles,
  readSettings,
} from "./backend-setting-reads.test-utils";

const scan = (text: string) => {
  const { names, unresolved } = readSettings([{ path: "module.ts", text }]);
  return { names: [...names.keys()], unresolved };
};

test("the declared production settings are exactly those the backend reads", async () => {
  const sources = await productionSourceFiles();
  // Sanity: the scan covers the entrypoint and the packages it runs.
  const paths = sources.map(({ path }) => path);
  expect(paths).toContain("apps/deskohub-workspace-api/src/routes.ts");
  expect(paths).toContain(
    "packages/workspace-backend/src/shared/cloudinary.ts"
  );

  const { names, unresolved } = readSettings(sources);
  expect(unresolved).toEqual([]);

  const undeclared = [...names].filter(
    ([name]) => !Object.hasOwn(productionBackendSettings, name)
  );
  expect(undeclared).toEqual([]);

  const unread = Object.keys(productionBackendSettings).filter(
    (name) => !names.has(name)
  );
  expect(unread).toEqual([]);
}, 60_000);

test("the image sets every setting declared as coming from it", async () => {
  const dockerfile = await Bun.file(
    new URL("../Dockerfile", import.meta.url)
  ).text();
  const [, production = ""] = dockerfile.split("AS production-runtime");
  for (const [name, { from }] of Object.entries(productionBackendSettings)) {
    if (from === "image") expect(production).toContain(`${name}=`);
  }
});

test("the scan finds each way the backend names a setting", () => {
  expect(
    scan(`
      const literal = Config.option(Config.Redacted("LITERAL"));
      const decoded = Config.schema(Codec, "DECODED");
      const keyed = Config.String(\`KEYED_\${id}\`);
      const optional = (name: string) => Config.String(name);
      const settingOr = (name: string, other: string) => optional(name);
      settingOr("THROUGH_HELPERS", "x");
      process.env.DIRECT ?? process.env["INDEXED"];
      const environment = process.env;
      environment.ALIASED;
      const schema = Schema.Struct({ FIELD: Schema.String });
      readEnvSchema(schema);
    `)
  ).toEqual({
    names: [
      "LITERAL",
      "DECODED",
      "KEYED_*",
      "THROUGH_HELPERS",
      "DIRECT",
      "INDEXED",
      "ALIASED",
      "FIELD",
    ],
    unresolved: [],
  });
});

test("the scan reports a read whose setting it cannot name", () => {
  for (const text of [
    "names.map((name) => Config.String(name));",
    "Config.String(chosen);",
    "const read = Config.String;",
    'Config.nested(inner, "PREFIX");',
    "export const optional = (name: string) => Config.String(name);",
    "const optional = (name: string) => Config.String(name); const alias = optional;",
    "decode(process.env);",
    "const { SECRET } = process.env;",
    "readEnvSchema(imported);",
    'import { Config as Settings } from "effect";',
    'import { String } from "effect/Config";',
    'import { env } from "node:process";',
  ]) {
    expect({ text, reported: scan(text).unresolved.length > 0 }).toEqual({
      text,
      reported: true,
    });
  }
});
