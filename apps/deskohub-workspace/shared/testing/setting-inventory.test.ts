import { describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import {
  declarationGraph,
  type ModuleSources,
} from "./declaration-graph.test-utils";
import { isPreviewOnly } from "./preview-only-code.test-utils";
import {
  hasUnlistedSetting,
  type ListedSettings,
  settingGraph,
  staleSettings,
  unlistedSettings,
} from "./setting-inventory.test-utils";

type Files = Readonly<Record<string, string>>;

/** An application's source held in memory, its imports written in full. */
const sourcesOf = (files: Files): ModuleSources => ({
  read: async (path) => files[path] ?? "",
  resolve: (specifier, importer) =>
    [specifier, join(dirname(importer), specifier)]
      .map((path) => `${path}.ts`)
      .find((path) => Object.hasOwn(files, path)),
});

const site: Files = {
  "site/page.ts": `
    import { accountPage } from "./account";
    import { uploadAvatar } from "./avatar";
    import { session } from "./session";
    export default () => [accountPage(), uploadAvatar, session];
  `,
  "site/proxy.ts": `
    import { session } from "./session";
    export const proxy = () => session;
  `,
  "site/account.ts": `
    import { customers } from "package/customers";
    import { photos } from "package/photos";
    export const accountPage = () => [customers, photos];
  `,
  "site/avatar.ts": `
    import { customers } from "package/customers";
    import { photos } from "package/photos";
    export const uploadAvatar = () => [customers, photos];
  `,
  "site/session.ts": `
    import { signIn } from "package/sign-in";
    export const session = signIn;
  `,
  "package/customers.ts": `
    import { backendEnv } from "package/settings";
    export const customers = () => backendEnv.DATABASE_URL;
    export const customerName = (name: string) => name.trim();
  `,
  "package/photos.ts": `
    import { photoSchema, read } from "package/settings";
    export const photos = () => read(photoSchema);
  `,
  "package/sign-in.ts": `
    import { backendEnv } from "package/settings";
    export const signIn = () => backendEnv.GOOGLE_CLIENT_SECRET;
  `,
  "package/settings.ts": `
    export const photoSchema = { PHOTO_KEY: "", PHOTO_SECRET: "" };
    export const backendEnv = { DATABASE_URL: "", GOOGLE_CLIENT_SECRET: "" };
    export const read = (schema: object) => schema;
  `,
};

const account = {
  code: ["site/account.ts"],
  settings: ["DATABASE_URL", "PHOTO_KEY", "PHOTO_SECRET"],
};
const avatar = { ...account, code: ["site/avatar.ts"] };
const inventory: readonly ListedSettings[] = [account, avatar];

const graphOf = async (changes: Files = {}) => {
  const files = { ...site, ...changes };
  const starts = ["site/page.ts", "site/proxy.ts"];
  return settingGraph(
    await declarationGraph(starts, sourcesOf(files), isPreviewOnly),
    {
      declares: new Set(["package/settings.ts"]),
      isOwn: (path) => path.startsWith("site/"),
      settingsNamed: new Map([
        ["DATABASE_URL", ["DATABASE_URL"]],
        ["GOOGLE_CLIENT_SECRET", ["GOOGLE_CLIENT_SECRET"]],
        ["photoSchema", ["PHOTO_KEY", "PHOTO_SECRET"]],
      ]),
      starts,
      // Only the backend signs anyone in.
      worksElsewhere: new Set(["site/session.ts"]),
    }
  );
};

/** What changing some files leaves unlisted. */
const unlistedAfter = async (changes: Files) => {
  const graph = await graphOf(changes);
  const unlisted = unlistedSettings(graph, inventory);
  expect(hasUnlistedSetting(graph, inventory)).toBe(unlisted.length > 0);
  return unlisted;
};

describe("the setting inventory", () => {
  test("accepts a list that matches the code", async () => {
    expect(await unlistedAfter({})).toEqual([]);
    expect(staleSettings(await graphOf(), inventory)).toEqual([]);
  });

  test("reports a use whose entry is deleted although another lists the same settings", async () => {
    expect(unlistedSettings(await graphOf(), [account])).toEqual([
      "site/avatar.ts: DATABASE_URL",
      "site/avatar.ts: PHOTO_KEY",
      "site/avatar.ts: PHOTO_SECRET",
    ]);
  });

  test("reports a new reader of a setting another module may lead to", async () => {
    const reading = {
      "its own code": `
        import { backendEnv } from "package/settings";
        export const proxy = () => backendEnv.GOOGLE_CLIENT_SECRET;
      `,
      "package code": `
        import { signIn } from "package/sign-in";
        export const proxy = () => signIn();
      `,
      "package code it loads later": `
        export const proxy = () => import("package/sign-in");
      `,
    };

    for (const proxy of Object.values(reading)) {
      expect(await unlistedAfter({ "site/proxy.ts": proxy })).toEqual([
        "site/proxy.ts: GOOGLE_CLIENT_SECRET",
      ]);
    }
  });

  test("reports a setting a module reads itself although its work runs elsewhere", async () => {
    expect(
      await unlistedAfter({
        "site/session.ts": `
          import { backendEnv } from "package/settings";
          export const session = () => backendEnv.DATABASE_URL;
        `,
      })
    ).toEqual(["site/session.ts: DATABASE_URL"]);
  });

  test("follows wrappers, aliases and re-exports to the module that uses them", async () => {
    expect(
      await unlistedAfter({
        "site/proxy.ts": `
          import { greet } from "./greeting";
          export const proxy = () => greet();
        `,
        "site/greeting.ts": `
          import * as names from "package/names";
          const wrapped = (run: () => object) => () => run();
          const greetCustomer = wrapped(() => names.find());
          export { greetCustomer as greet };
        `,
        "package/names.ts": `export { customers as find } from "package/customers";`,
      })
    ).toEqual(["site/greeting.ts: DATABASE_URL"]);
  });

  test("leaves out what a module only takes a helper or a type from", async () => {
    expect(
      await unlistedAfter({
        "site/proxy.ts": `
          import { customerName } from "package/customers";
          import type { signIn } from "package/sign-in";
          export const proxy = (name: string): typeof signIn | string => customerName(name);
        `,
      })
    ).toEqual([]);
  });

  test("counts a branch only previews take for the build, not for a request", async () => {
    const choose = `
      if (transport === "local") return customers();
      return "remote";
    `;
    const proxy = (body: string) => ({
      "site/proxy.ts": `
        import { customers } from "package/customers";
        export const proxy = async (transport: string) => { ${body} };
      `,
    });

    expect(await unlistedAfter(proxy(choose))).toEqual([]);
    expect(await unlistedAfter(proxy(`"use cache"; ${choose}`))).toEqual([
      "site/proxy.ts: DATABASE_URL",
    ]);
  });

  test("reports a listed module or setting the code no longer needs", async () => {
    const graph = await graphOf({
      "site/avatar.ts": `
        import { photos } from "package/photos";
        export const uploadAvatar = () => photos;
      `,
    });

    expect(staleSettings(graph, inventory)).toEqual([
      "site/avatar.ts: DATABASE_URL",
    ]);
    expect(
      staleSettings(graph, [
        account,
        {
          code: ["site/avatar.ts", "site/deleted.ts"],
          settings: ["PHOTO_KEY", "PHOTO_SECRET"],
        },
      ])
    ).toEqual(["site/avatar.ts: site/deleted.ts"]);
  });

  test("keeps a setting when two listed modules cover for each other", async () => {
    const covering = [
      account,
      avatar,
      {
        code: ["site/proxy.ts", "site/lookup.ts"],
        settings: ["DATABASE_URL"],
      },
    ];
    const graph = await graphOf({
      "site/proxy.ts": `
        import { lookup } from "./lookup";
        export const proxy = () => lookup();
      `,
      "site/lookup.ts": `
        import { customers } from "package/customers";
        export const lookup = () => customers();
      `,
    });

    // Either module will do, but the entry can't drop the setting.
    expect(staleSettings(graph, covering)).toEqual([
      "site/proxy.ts: site/lookup.ts",
      "site/proxy.ts: site/proxy.ts",
    ]);
  });
});

describe("code only a preview runs", () => {
  /** Whether production runs `here` in a function with this body. */
  const runsHere = async (body: string) => {
    const { keptLeadsTo } = await declarationGraph(
      ["run.ts"],
      sourcesOf({
        "run.ts": `
          import { here, there } from "./work";
          export const run = async (backend, remote, ready) => { ${body} };
        `,
        "work.ts": "export const here = 1; export const there = 2;",
      }),
      isPreviewOnly
    );
    return keptLeadsTo.get("run.ts#run")?.includes("work.ts#export here");
  };

  test.each([
    `if (backend.transport === "local") return here;`,
    `if (backend.transport !== "local") { return there; } return here;`,
    `if (Option.isSome(remote)) return there; return here;`,
    `return backend.transport === "local" ? here : there;`,
    `return Option.isNone(remote) ? here : there;`,
    `if (ready && backend.transport === "local") return here;`,
    `const prepared = here; if (Option.isSome(remote)) return there; return prepared;`,
    `return withMobileTransport(here, there);`,
  ])("is left out of %s", async (body) => {
    expect(await runsHere(body)).toBe(false);
  });

  test.each([
    "return here;",
    `if (backend.transport === "rpc") return here;`,
    `if (backend.transport !== "local") return here;`,
    `if (ready || backend.transport === "local") return here;`,
    `if (ready && backend.transport !== "local") return there; return here;`,
    `if (backend.transport !== "local") { there(); } return here;`,
    `const prepared = here; if (backend.transport === "local") return prepared; return prepared;`,
    `return withMobileTransport(there, here);`,
    `return somethingElse(here, there);`,
  ])("does not cover %s", async (body) => {
    expect(await runsHere(body)).toBe(true);
  });
});
