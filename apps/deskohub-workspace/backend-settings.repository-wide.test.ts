import { expect, test } from "bun:test";
import { resolve } from "node:path";
import * as backendSchemas from "@deskohub/workspace-backend/shared/env/workspace-env.schema";
import { backendEnvSchema } from "@deskohub/workspace-backend/shared/env/workspace-server-env.schema";
import { productionBackendSettings } from "../../packages/workspace-infrastructure/src/config/production-backend-settings";
import rootTurbo from "../../turbo.json" with { type: "json" };
import { websiteServerEnvSchema } from "./env.schema";
import {
  remainingBackendUses,
  requiredBackendSettings,
} from "./remaining-backend-uses";
import {
  declarationGraph,
  repositorySources,
} from "./shared/testing/declaration-graph.test-utils";
import { isPreviewOnly } from "./shared/testing/preview-only-code.test-utils";
import {
  hasUnlistedSetting,
  type ListedSettings,
  settingGraph,
  staleSettings,
  unlistedSettings,
} from "./shared/testing/setting-inventory.test-utils";
import appTurbo from "./turbo.json" with { type: "json" };

interface Exemption {
  readonly because: string;
  /** The only website modules it covers. */
  readonly code: readonly string[];
}

/**
 * Website modules whose work production never does here. The backend code they
 * lead to doesn't count, but a setting they read themselves still does.
 */
const worksElsewhere: readonly Exemption[] = [
  {
    because: "Production's queues deliver to the backend.",
    code: [
      "app/api/queues/workspace/email-automation-unit/route.ts",
      "app/api/queues/workspace/email-campaign-send/route.ts",
      "app/api/queues/workspace/fio-account-poll/route.ts",
      "app/api/queues/workspace/late-payment-recovery/route.ts",
      "app/api/queues/workspace/paid-fulfillment/route.ts",
      "app/api/queues/workspace/reservation-hold-cleanup/route.ts",
    ],
  },
  {
    because: "Only previews and tests serve these.",
    code: [
      "app/[locale]/(site)/(testing-only)/dotypos-tables/page.tsx",
      "app/api/preview-payments/mock-payment/route.ts",
      "app/api/preview-payments/nexi/route.ts",
    ],
  },
  {
    because: "The backend does this work in production.",
    code: [
      "features/account/backend/account-data-export-transport.server.ts",
      "features/account/backend/account-data-export.service.ts",
      "features/account/backend/customer-invoice-transport.server.ts",
      "features/account/backend/customer-invoice.service.ts",
      "features/administrators/backend/administrator-roster.service.ts",
      "features/checkout/backend/checkout/checkout-payment-return-route.server.ts",
      "features/contact/actions/contact.ts",
      "features/email-campaigns/backend/campaign-operations.service.ts",
      "features/reservation/backend/workspace-availability-loader.ts",
    ],
  },
  {
    because:
      "Signing in runs on the backend. What recognising a session needs is a remaining use.",
    code: ["features/account/server/auth.server.ts"],
  },
  {
    because: "Lists the published tools without running any.",
    code: ["features/public-pages/backend/llms-txt.server.ts"],
  },
  {
    because: "Runs for a signed-in request, which asks the backend.",
    code: ["features/feature-flags/backend/website-flag-account.server.ts"],
  },
];

/** Settings production may lack here although these modules lead to them. */
const unneededInProduction: readonly (Exemption & ListedSettings)[] = [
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
    settings: [
      "WORKSPACE_TASKS_AUDIENCE",
      "WORKSPACE_TASKS_INVOKER_EMAIL",
      "WORKSPACE_TASKS_PROJECT_ID",
    ],
    because: "Only a container host receives Cloud Tasks deliveries.",
    code: [
      "shared/backend/google-cloud/google-invokers.ts",
      "shared/backend/queue/cloud-tasks-queue-consumer.ts",
    ],
  },
  {
    settings: ["POSTHOG_EMAIL_SECRET_KEY"],
    because: "Every email service reads it; only campaign email needs it.",
    code: [
      "app/[locale]/(site)/(minimal-header)/passes/entry-pack/page.tsx",
      "features/passes/backend/pass-checkout-transport.server.ts",
      "features/withdrawal/backend/withdrawal-transport.server.ts",
    ],
  },
  {
    settings: ["WORKSPACE_WEBHOOKS_ORIGIN"],
    because: "Only starting a payment reads it, which the backend does.",
    code: ["features/checkout/backend/payment/payment-session.ts"],
  },
  {
    settings: ["DATABASE_URL"],
    because: "Names the backend that belongs to a preview's database.",
    code: ["shared/rpc/workspace-backend-preview.server.ts"],
  },
];

const repository = resolve(import.meta.dir, "../..");
const website = "apps/deskohub-workspace/";
const inWebsite = (path: string) => `${website}${path}`;

const backendOnlySettings = Object.keys(backendEnvSchema.fields).filter(
  (name) => !Object.hasOwn(websiteServerEnvSchema.fields, name)
);

/** Each setting by its name, and by the schema of a group read whole. */
const settingsNamed = new Map([
  ...Object.entries(backendSchemas).flatMap(([name, schema]) =>
    "fields" in schema
      ? [
          [
            name,
            backendOnlySettings.filter((setting) =>
              Object.hasOwn(schema.fields, setting)
            ),
          ] as const,
        ]
      : []
  ),
  ...backendOnlySettings.map((name) => [name, [name]] as const),
]);

const declares = new Set([
  ...[
    "env.ts",
    "env.schema.ts",
    "remaining-backend-uses.ts",
    // Shows whatever this deployment holds, needed or not.
    "features/secrets/admin/secrets.server.ts",
  ].map(inWebsite),
  "packages/workspace-backend/src/shared/env/workspace-env.schema.ts",
  "packages/workspace-backend/src/shared/env/workspace-env.ts",
]);

/** The files Next.js loads by name; each leads to what the website runs. */
const starts = [
  ...new Bun.Glob(
    "app/**/{page,layout,template,loading,error,global-error,not-found,default,route,sitemap,robots}.{ts,tsx}"
  ).scanSync(import.meta.dir),
  "instrumentation.ts",
  "proxy.ts",
].map(inWebsite);

const code = await declarationGraph(
  starts,
  repositorySources(repository),
  isPreviewOnly
);
const graphWithout = (counted?: string) =>
  settingGraph(code, {
    declares,
    isOwn: (path) => path.startsWith(website),
    settingsNamed,
    starts,
    worksElsewhere: new Set(
      worksElsewhere
        .flatMap((exemption) => exemption.code)
        .filter((path) => path !== counted)
        .map(inWebsite)
    ),
  });
const graph = graphWithout();

const listed: readonly ListedSettings[] = [
  ...remainingBackendUses.map((use) => ({
    code: use.code.map(inWebsite),
    settings: [...use.settings, ...("optional" in use ? use.optional : [])],
  })),
  ...unneededInProduction.map((exemption) => ({
    code: exemption.code.map(inWebsite),
    settings: exemption.settings,
  })),
];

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

test("every website module that leads to a backend setting is listed with it", () => {
  // Each line is a module and a setting it leads to without an entry. Move the
  // work to the backend, or say in `remaining-backend-uses.ts` what needs it.
  expect(unlistedSettings(graph, listed)).toEqual([]);
}, 60_000);

test("every listed module and setting is still needed", () => {
  // Each line is an entry, by its first module, and what it no longer needs.
  // Delete one and run this again, because two modules can cover for each other.
  expect(staleSettings(graph, listed)).toEqual([]);
}, 60_000);

test("every module whose work runs elsewhere still leads to a backend setting", () => {
  expect(
    worksElsewhere
      .flatMap((exemption) => exemption.code)
      .filter((path) => !hasUnlistedSetting(graphWithout(path), listed))
  ).toEqual([]);
}, 60_000);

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
