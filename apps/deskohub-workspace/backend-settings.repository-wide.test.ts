import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import * as backendSchemas from "@deskohub/workspace-backend/shared/env/workspace-env.schema";
import { backendEnvSchema } from "@deskohub/workspace-backend/shared/env/workspace-server-env.schema";
import { productionBackendSettings } from "../../packages/workspace-infrastructure/src/config/production-backend-settings";
import rootTurbo from "../../turbo.json" with { type: "json" };
import { websiteServerEnvSchema } from "./env.schema";
import {
  remainingBackendSettings,
  remainingBackendUses,
  requiredBackendSettings,
} from "./remaining-backend-uses";
import { runtimeImportGraph } from "./shared/testing/runtime-import-graph.test-utils";
import appTurbo from "./turbo.json" with { type: "json" };

/**
 * Backend settings the website's code can reach although production needs none
 * of them here, by why. `code` names the only website modules that may lead to
 * them, so another use fails until the setting becomes a remaining use or its
 * code moves to the backend.
 */
const unneededInProduction: readonly {
  readonly settings: readonly string[];
  readonly because: string;
  readonly code?: readonly string[];
}[] = [
  {
    settings: [
      "EMAIL_CAMPAIGN_ADMIN_INBOX",
      "EMAIL_CAMPAIGN_FROM",
      "EMAIL_CAMPAIGN_REPLY_TO",
    ],
    because: "The backend prepares and sends production's campaigns.",
    code: [
      "features/admin-cli/workspace-admin-api.server.ts",
      "features/administration-agent-tools/administration-assistant-api.server.ts",
      "features/email-campaigns/automation/backend/automation-unit-processor.service.ts",
      "features/email-campaigns/automation/backend/automation-unit-queue-consumer.ts",
      "features/email-campaigns/backend/campaign-delivery.service.ts",
      "features/email-campaigns/backend/campaign-operations.service.ts",
      "features/email-campaigns/backend/campaign-send-queue-consumer.ts",
    ],
  },
  {
    settings: [
      "MOBILE_UPDATES_PUBLISH_TOKEN",
      "MOBILE_UPDATES_SIGNING_PRIVATE_KEY",
    ],
    because: "The backend publishes and signs production's app updates.",
    code: ["features/mobile-updates/backend/mobile-update-transport.server.ts"],
  },
  {
    settings: ["REVIEW_ACCOUNT_CREDENTIALS"],
    because: "Only signing in reads it, which production does on the backend.",
    code: ["features/account/server/auth.server.ts"],
  },
  {
    settings: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
    because:
      "Only signing in reads them, which production does on the backend.",
  },
  {
    settings: [
      "WORKSPACE_TASKS_AUDIENCE",
      "WORKSPACE_TASKS_INVOKER_EMAIL",
      "WORKSPACE_TASKS_PROJECT_ID",
    ],
    because: "Only a container host receives Cloud Tasks deliveries.",
    code: [
      "shared/backend/google-cloud/google-invokers.ts",
      "shared/backend/queue/cloud-tasks-queue-consumer.ts",
      "shared/backend/queue/frontend-invalidation-client.ts",
    ],
  },
  {
    settings: ["DOTYPOS_RESERVATION_WEBHOOK_SECRET"],
    because: "Decoded with the Dotypos connection; only its webhook uses it.",
  },
  {
    settings: ["POSTHOG_EMAIL_SECRET_KEY"],
    because: "Every email service reads it; only campaign email needs it.",
  },
  {
    settings: ["WORKSPACE_WEBHOOKS_ORIGIN"],
    because: "Only starting a payment reads it, which the backend does.",
  },
];

const repository = resolve(import.meta.dir, "../..");
const website = "apps/deskohub-workspace/";

const backendOnlySettings = Object.keys(backendEnvSchema.fields).filter(
  (name) => !Object.hasOwn(websiteServerEnvSchema.fields, name)
);

/** Modules that declare or list settings rather than use them. */
const declarations = new Set([
  `${website}env.ts`,
  `${website}env.schema.ts`,
  `${website}remaining-backend-uses.ts`,
  // Shows whatever this deployment holds, needed or not.
  `${website}features/secrets/admin/secrets.server.ts`,
  "packages/workspace-backend/src/shared/env/workspace-env.schema.ts",
  "packages/workspace-backend/src/shared/env/workspace-env.ts",
]);

/** The setting groups backend code reads whole, by the schema that names them. */
const settingGroups = Object.entries(backendSchemas).flatMap(
  ([name, schema]) =>
    "fields" in schema ? [[name, Object.keys(schema.fields)] as const] : []
);

/** The backend settings a module's code names, comments and types left out. */
const settingsNamedIn = async (path: string) => {
  if (declarations.has(path) || !/\.tsx?$/.test(path)) return [];
  const code = new Bun.Transpiler({
    loader: path.endsWith(".tsx") ? "tsx" : "ts",
  }).transformSync(await Bun.file(join(repository, path)).text());
  const words = new Set(code.match(/\b\w+\b/g));
  return [
    ...backendOnlySettings.filter((name) => words.has(name)),
    ...settingGroups.flatMap(([name, settings]) =>
      words.has(name) ? settings : []
    ),
  ];
};

/** The files Next.js loads by name; each leads to what the website runs. */
const entries = [
  ...new Bun.Glob(
    "app/**/{page,layout,template,loading,error,global-error,not-found,default,route,sitemap,robots}.{ts,tsx}"
  ).scanSync(import.meta.dir),
  "instrumentation.ts",
  "proxy.ts",
];

/** Every module the deployed website can load, and the settings it names. */
const { imports, modules } = await runtimeImportGraph(
  entries.map((path) => join(import.meta.dir, path)),
  repository
);
const namedSettings = new Map(
  await Promise.all(
    modules.map(async (path) => [path, await settingsNamedIn(path)] as const)
  )
);
const importers = new Map<string, string[]>();
for (const [path, imported] of imports) {
  for (const name of imported) {
    importers.set(name, [...(importers.get(name) ?? []), path]);
  }
}

/** Every module reached from `starts`; `next` says where each one leads. */
const reach = (
  starts: readonly string[],
  next: (path: string) => readonly string[]
) => {
  const reached = new Set(starts);
  for (const path of reached) {
    for (const following of next(path)) reached.add(following);
  }
  return [...reached];
};

const settingsReachedFrom = (path: string) =>
  new Set(
    reach([path], (from) => imports.get(from) ?? []).flatMap(
      (from) => namedSettings.get(from) ?? []
    )
  );

/** The website modules that name a setting or import package code that does. */
const websiteModulesUsing = (setting: string) =>
  reach(
    modules.filter((path) => namedSettings.get(path)?.includes(setting)),
    (path) => (path.startsWith(website) ? [] : (importers.get(path) ?? []))
  )
    .filter((path) => path.startsWith(website))
    .map((path) => path.slice(website.length))
    .sort();

test("the website's contract holds no backend credential but the PostHog key flags need", () => {
  // A production credential is a setting whose release variable pins a Secret
  // Manager version.
  const credentials = Object.entries(productionBackendSettings).flatMap(
    ([name, setting]) =>
      setting.from === "deploy" && setting.variable.endsWith("_VERSION")
        ? [name]
        : []
  );

  expect(credentials).toContain("DATABASE_URL");
  expect(
    credentials.filter((name) =>
      Object.hasOwn(websiteServerEnvSchema.fields, name)
    )
  ).toEqual(["POSTHOG_API_KEY"]);
});

test.each(remainingBackendUses.map((use) => [use.use, use] as const))(
  "%s still reaches the settings it lists",
  (_name, use) => {
    const listed = [
      ...use.settings,
      ...("optional" in use ? use.optional : []),
    ];
    const reached = use.code.map(
      (path) => [path, settingsReachedFrom(`${website}${path}`)] as const
    );

    // Code that no longer exists, or no longer reads a setting, leaves the list.
    expect(
      reached
        .filter(([, settings]) => settings.size === 0)
        .map(([path]) => path)
    ).toEqual([]);
    expect(
      listed.filter(
        (name) => !reached.some(([, settings]) => settings.has(name))
      )
    ).toEqual([]);
  }
);

test("production website code reads a backend setting only for a remaining use", () => {
  const used = new Set([...namedSettings.values()].flat());
  const remaining = new Set<string>(remainingBackendSettings);

  expect([...used].filter((name) => !remaining.has(name)).sort()).toEqual(
    unneededInProduction.flatMap(({ settings }) => settings).sort()
  );
});

test.each(
  unneededInProduction.flatMap(({ settings, code }) =>
    code ? [[settings.join(", "), settings, code] as const] : []
  )
)("only the listed website modules lead to %s", (_names, settings, code) => {
  expect([...new Set(settings.flatMap(websiteModulesUsing))].sort()).toEqual([
    ...code,
  ]);
});

test("the production build receives every setting it refuses to start without", () => {
  const passed = new Set([
    ...rootTurbo.globalPassThroughEnv,
    ...appTurbo.tasks["build:compile"].passThroughEnv,
  ]);
  const generated = new Set(appTurbo.tasks["build:generate"].passThroughEnv);

  expect(
    [...requiredBackendSettings].filter((name) => !passed.has(name))
  ).toEqual([]);
  expect(
    appTurbo.tasks["build:compile"].passThroughEnv.filter(
      (name) => !generated.has(name)
    )
  ).toEqual([]);
});
