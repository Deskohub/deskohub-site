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

test("the scan names the setting in each plain read", () => {
  expect(
    scan(`
      import { Config } from "effect";
      const literal = Config.option(Config.Redacted("LITERAL"));
      const decoded = Config.schema(Codec, "DECODED");
      const keyed = Config.String(\`KEYED_\${id}\`);
      const optional = (name: string) => Config.String(name);
      const settingOr = (name: string, other: string) => optional(name);
      settingOr("THROUGH_HELPERS", "x");
      process.env.DIRECT ?? process.env["INDEXED"];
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
      "FIELD",
    ],
    unresolved: [],
  });
});

test("the scan ignores other things that share a reader's name", () => {
  expect(
    scan(`
      import { Config, Effect } from "effect";
      const run = (process: (unit: string) => void) => process("unit");
      processor.process(unit);
      const service = { process: run };
      const wrap = <Config>(config: Config): Config => config;
      type Settings = Config.Config<string>;
      process.cwd();
      process.once("SIGTERM", stop);
      container.env.NAME;
    `)
  ).toEqual({ names: [], unresolved: [] });
});

const unnamedReads = {
  "an environment alias": [
    "const environment = process.env; environment.SECRET;",
    "const environment = process.env; const { SECRET } = environment;",
    'const environment = process.env; environment["SECRET"];',
    "const environment = process.env; const again = environment;",
    "const environment = process.env; decode(environment);",
    "const read = () => { const environment = process.env; return { environment }; }; const { SECRET } = read().environment;",
    "let environment; environment = process.env;",
  ],
  "process.env used whole": [
    "decode(process.env);",
    "const { SECRET } = process.env;",
    "const copy = { ...process.env };",
    "process.env[name];",
    "Object.keys(process.env);",
    'const present = "SECRET" in process.env;',
  ],
  "process reached another way": [
    "const { env: hostEnvironment } = process; hostEnvironment.SECRET;",
    'process["env"].SECRET;',
    "const host = process; host.env.SECRET;",
    "read(process);",
    "const holder = { process };",
    "(process as Host).env.SECRET;",
    "declare const process: Host; process.env;",
    "globalThis.process.env.SECRET;",
    'globalThis["process"].env.SECRET;',
    'const key = "process"; globalThis[key].env.SECRET;',
    "const { process: host } = globalThis;",
    "let host; ({ process: host } = globalThis);",
    "let host; ({ outer: { process: host } } = holder);",
    "const { process } = globalThis; process.env.SECRET;",
    'import { env } from "node:process";',
    'import host from "node:process";',
    'import host from "process";',
    'import * as host from "node:process";',
    'export { env } from "node:process";',
    'const host = await import("node:process");',
    'const host = require("process");',
    "Bun.env.SECRET;",
    "const { env } = Bun;",
    "import.meta.env.SECRET;",
    "const { env } = import.meta;",
    'import.meta["env"].SECRET;',
  ],
  "a Config read without a literal name": [
    "names.map((name) => Config.String(name));",
    "Config.String(chosen);",
    "Config.String();",
    "Config.String(...names);",
    'Config.String("PREFIX_" + name);',
    `Config.String(\`PREFIX_\${name}_SUFFIX\`);`,
    'Config.nested(inner, "PREFIX");',
    'Config.String("NAME").pipe(Config.nested("PREFIX"));',
    'Config.Unfamiliar("SECRET");',
    "export const optional = (name: string) => Config.String(name);",
    "const optional = (name: string) => Config.String(name); export { optional };",
    "const optional = (name: string) => Config.String(name); const alias = optional;",
    'const optional = (name: string) => { name = other; return Config.String(name); }; optional("NAME");',
    'const optional = (name: string) => { const read = () => { const name = other; return Config.String(name); }; return read(); }; optional("NAME");',
  ],
  "Config under another name": [
    "const read = Config.String;",
    "const C = Config; C.String(name);",
    'const { String: S } = Config; S("SECRET");',
    'Config["String"]("SECRET");',
    "read(Config);",
    'Config.String.call(undefined, "SECRET");',
    'import { Config as Settings } from "effect"; Settings.String("SECRET");',
    'import * as E from "effect"; E.Config.String("SECRET");',
    'import * as E from "effect"; const { Config: C } = E;',
    'import * as E from "effect"; read(E);',
    'import { String } from "effect/Config"; String("SECRET");',
    'import * as EnvConfig from "effect/Config"; EnvConfig.String("SECRET");',
    'export { Config } from "effect";',
    'export * from "effect";',
    'const { Config: C } = await import("effect");',
  ],
  "a ConfigProvider": [
    'import { ConfigProvider } from "effect"; ConfigProvider.fromEnv().load(["SECRET"]);',
    'const provider = yield* ConfigProvider.ConfigProvider; provider.load(["SECRET"]);',
    'const read = (provider: ConfigProvider.ConfigProvider) => provider.load(["SECRET"]);',
    'import * as Provider from "effect/ConfigProvider";',
    'import { ConfigProvider as Provider } from "effect";',
  ],
  "readEnvSchema on an unknown schema or under another name": [
    "readEnvSchema(imported);",
    "readEnvSchema(Schema.Struct({ SECRET: Schema.String }));",
    "const schema = Schema.Struct({ ...fields }); readEnvSchema(schema);",
    "{ const schema = Schema.Struct({ A: Schema.String }); } { const schema = Schema.Struct({ B: Schema.String }); readEnvSchema(schema); }",
    'import { readEnvSchema as readSettings } from "./env-schema-config"; readSettings(schema);',
    'import * as Env from "./env-schema-config"; Env.readEnvSchema(schema);',
    'import * as Env from "./env-schema-config"; Env["readEnvSchema"](schema);',
    "const readSettings = readEnvSchema;",
    "read(readEnvSchema);",
  ],
};

for (const [description, sources] of Object.entries(unnamedReads)) {
  test(`the scan reports ${description}`, () => {
    for (const text of sources) {
      expect({ text, reported: scan(text).unresolved.length > 0 }).toEqual({
        text,
        reported: true,
      });
    }
  });
}

test("a listed exception covers one read, not a second of the same spelling", () => {
  const path = "packages/workspace-backend/src/shared/env/env-schema-config.ts";
  const text = "fields.map((name) => Config.String(name));";
  expect(readSettings([{ path, text }]).unresolved).toEqual([]);
  expect(
    readSettings([{ path, text: `${text}\n${text}` }]).unresolved
  ).toHaveLength(1);
});

test("the scan reports a read's file and line", () => {
  expect(scan("\nconst { SECRET } = process.env;").unresolved).toEqual([
    "module.ts:2 process.env",
  ]);
});
